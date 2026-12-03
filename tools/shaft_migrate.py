#!/usr/bin/env python3
"""Organiza as imagens antigas do Shaft em pastas por artista do Pixiv."""

import argparse
from collections import Counter, defaultdict
from contextlib import closing
from email.utils import parsedate_to_datetime
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
from tempfile import NamedTemporaryFile
from time import monotonic, sleep, time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

WORK_ID = re.compile(r'(?:^|[ _])([1-9][0-9]{0,19})(?:[ _]p[0-9]+)?$', re.IGNORECASE)
CAMERA_NAME = re.compile(r'(?:IMG|DSC|DSCF|PXL|MVIMG|SCREEN[ _-]?SHOT)[ _-][0-9]+(?:[ _.-][0-9]+)*', re.IGNORECASE)
ARTIST_ID = re.compile(r'.+ \(([1-9][0-9]{0,19})\)$')
PIXIV_ID = re.compile(r'[1-9][0-9]{0,19}')
IMAGE_TYPES = {'.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.jxl'}
PIXIV = 'https://www.pixiv.net'
CHUNK_SIZE = 1024 * 1024


def work_id(filename):
    path = Path(filename)
    if path.suffix.lower() not in IMAGE_TYPES or CAMERA_NAME.fullmatch(path.stem):
        return None
    match = WORK_ID.search(path.stem)
    return match[1] if match else None


def artist_folder(name, artist_id):
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f\x7f]', '_', name).strip(' .')
    name = name.encode('utf-8')[:180].decode('utf-8', errors='ignore').rstrip(' .')
    return f'{name or "Pixiv"} ({artist_id})'


def index_destination(destination, requested_ids):
    folders = defaultdict(list)
    authors = defaultdict(set)
    if not destination.is_dir():
        return folders, authors
    for folder in destination.iterdir():
        match = ARTIST_ID.fullmatch(folder.name)
        if not match or folder.is_symlink() or not folder.is_dir():
            continue
        artist_id = match[1]
        folders[artist_id].append(folder.name)
        if requested_ids:
            for item in folder.iterdir():
                artwork_id = work_id(item.name)
                if artwork_id in requested_ids and not item.is_symlink() and item.is_file():
                    authors[artwork_id].add(artist_id)
    return folders, authors


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def author_from_metadata(entry, artwork_id):
    if not isinstance(entry, dict) or str(entry.get('id', entry.get('illustId'))) != artwork_id:
        return None
    artist_id = str(entry.get('userId'))
    name = entry.get('userName')
    if PIXIV_ID.fullmatch(artist_id) and isinstance(name, str) and name.strip():
        return artist_id, name
    return None


def fetch_authors(open_request, artwork_id, wanted_ids):
    request = Request(f'{PIXIV}/ajax/illust/{artwork_id}', headers={
        'Accept': 'application/json',
        'Referer': f'{PIXIV}/artworks/{artwork_id}',
        'User-Agent': 'RHEA-Shaft-Migration/1.0',
    })
    with open_request(request, timeout=20) as response:
        payload = json.loads(response.read(2 * CHUNK_SIZE))
    if not isinstance(payload, dict):
        raise ValueError('Resposta inesperada do Pixiv.')
    if payload.get('error') is True:
        return {}
    body = payload.get('body')
    author = author_from_metadata(body, artwork_id)
    if payload.get('error') is not False or not author:
        raise ValueError('O Pixiv respondeu sem autoria verificável.')
    authors = {artwork_id: author}
    siblings = body.get('userIllusts')
    if isinstance(siblings, dict):
        for sibling_id in siblings.keys() & wanted_ids:
            sibling_author = author_from_metadata(siblings[sibling_id], sibling_id)
            if sibling_author and sibling_author[0] == author[0]:
                authors[sibling_id] = author
    return authors


def retry_deadline(header):
    try:
        delay = int(header) if header.isdigit() else parsedate_to_datetime(header).timestamp() - time()
    except (ValueError, TypeError, OverflowError):
        delay = 60
    return int(time() + max(1, delay) + 1)


def resolve_authors(db, wanted_ids, offline, open_request):
    db.execute('CREATE TABLE IF NOT EXISTS authors (work TEXT PRIMARY KEY, artist TEXT, name TEXT)')
    db.execute('CREATE TABLE IF NOT EXISTS cooldown (until INTEGER)')
    cached = {work: (artist, name) for work, artist, name in db.execute('SELECT * FROM authors')
              if work in wanted_ids}
    remaining = wanted_ids - cached.keys()
    if offline or not remaining:
        return cached, set(), None
    deadline = db.execute('SELECT MAX(until) FROM cooldown').fetchone()[0]
    if deadline and deadline > time():
        return cached, set(), f'Aguarde {int(deadline - time()) + 1} s antes de consultar o Pixiv.'
    unavailable = set()
    calls = 0
    next_request = 0
    paused = None
    for work in sorted(remaining):
        if work in cached:
            continue
        try:
            sleep(max(0, next_request - monotonic()))
            next_request = monotonic() + 1.0
            calls += 1
            if calls % 100 == 0:
                print(f'{calls} consultas ao Pixiv iniciadas.', file=sys.stderr, flush=True)
            authors = fetch_authors(open_request, work, remaining)
        except HTTPError as exc:
            with exc:
                if exc.code in (404, 410):
                    unavailable.add(work)
                    continue
                if exc.code in (429, 503):
                    deadline = retry_deadline(exc.headers.get('Retry-After', ''))
                    with db:
                        db.execute('DELETE FROM cooldown')
                        db.execute('INSERT INTO cooldown VALUES (?)', (deadline,))
                paused = f'Consultas pausadas pelo Pixiv (HTTP {exc.code}).'
                break
        except (URLError, OSError, ValueError, KeyboardInterrupt):
            paused = 'Consulta ao Pixiv interrompida. Execute a prévia novamente para retomar.'
            break
        if authors:
            new_authors = {key: author for key, author in authors.items() if key not in cached}
            with db:
                db.executemany('INSERT OR IGNORE INTO authors VALUES (?, ?, ?)',
                               [(key, *value) for key, value in new_authors.items()])
            cached.update(new_authors)
        else:
            unavailable.add(work)
    return cached, unavailable, paused


def build_plan(pictures, db, offline=False, open_request=None):
    source = pictures / 'ShaftImages'
    destination = pictures / 'Shaft' / 'Illusts'
    files = [(item, work_id(item.name)) for item in sorted(source.iterdir())
             if not item.is_symlink() and item.is_file() and item.suffix.lower() in IMAGE_TYPES]
    requested_ids = {artwork_id for _, artwork_id in files if artwork_id}
    folders, local = index_destination(destination, requested_ids)
    remote, unavailable, paused = resolve_authors(
        db, requested_ids - local.keys(), offline, open_request or build_opener(NoRedirect()).open
    )
    for artist_id, name in remote.values():
        if artist_id not in folders:
            folders[artist_id].append(artist_folder(name, artist_id))

    rows = []
    for item, artwork_id in files:
        row = {'arquivo': item.name, 'obra_pixiv': artwork_id, 'estado': 'sem_id'}
        artist_ids = local.get(artwork_id)
        if artwork_id:
            if artist_ids:
                candidates = [folder for artist_id in artist_ids for folder in folders[artist_id]]
            elif artwork_id in remote:
                candidates = folders[remote[artwork_id][0]]
            else:
                candidates = []
            if len(candidates) > 1:
                row['estado'] = 'autoria_ou_pasta_ambigua'
            elif candidates:
                folder = candidates[0]
                target = destination / folder / item.name
                snapshot = item.stat()
                occupied = (target.exists() or target.is_symlink() or target.parent.is_symlink()
                            or (target.parent.exists() and not target.parent.is_dir()))
                row.update(pasta=folder, bytes=snapshot.st_size, mtime_ns=snapshot.st_mtime_ns,
                           estado='destino_ocupado' if occupied else 'pronto')
            else:
                row['estado'] = 'obra_indisponivel' if artwork_id in unavailable else 'consulta_pendente'
        rows.append(row)
    return {'versao': 1, 'pictures': str(pictures), 'pausa': paused, 'arquivos': rows}


def write_plan(path, plan):
    with NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent, delete=False) as output:
        temporary_path = Path(output.name)
        try:
            json.dump(plan, output, ensure_ascii=False, indent=2)
            output.close()
            temporary_path.replace(path)
        finally:
            temporary_path.unlink(missing_ok=True)


def checked_roots(pictures):
    source = pictures / 'ShaftImages'
    shaft = pictures / 'Shaft'
    destination = shaft / 'Illusts'
    if source.is_symlink() or not source.is_dir():
        raise ValueError(f'Pasta de origem inválida: {source}')
    for folder in (shaft, destination):
        if folder.is_symlink() or (folder.exists() and not folder.is_dir()):
            raise ValueError(f'Pasta de destino inválida: {folder}')
    return source, destination


def file_snapshot(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def move_verified(source, target, snapshot):
    before = source.lstat()
    if not stat.S_ISREG(before.st_mode) or (before.st_size, before.st_mtime_ns) != snapshot:
        raise OSError('A origem mudou desde a prévia.')
    with source.open('rb') as original:
        if file_snapshot(os.fstat(original.fileno())) != file_snapshot(before):
            raise OSError('A origem mudou antes da cópia.')
        with target.open('xb') as copy:
            try:
                checksum = hashlib.sha256()
                while chunk := original.read(CHUNK_SIZE):
                    copy.write(chunk)
                    checksum.update(chunk)
                copy.flush()
                os.fsync(copy.fileno())
                with target.open('rb') as written:
                    if checksum.digest() != hashlib.file_digest(written, 'sha256').digest():
                        raise OSError('A cópia divergiu do original.')
                os.utime(target, ns=(before.st_atime_ns, before.st_mtime_ns))
                if file_snapshot(source.lstat()) != file_snapshot(before):
                    raise OSError('A origem mudou durante a cópia.')
            except (OSError, KeyboardInterrupt):
                target.unlink()
                raise
    source.unlink()


def apply_plan(pictures, plan):
    if plan.get('versao') != 1 or plan.get('pictures') != str(pictures):
        raise ValueError('A prévia pertence a outra pasta Pictures ou versão.')
    source, destination = checked_roots(pictures)
    ready = [row for row in plan['arquivos'] if row['estado'] == 'pronto']
    for row in ready:
        name, folder = row['arquivo'], row['pasta']
        artwork_id = work_id(name)
        if (name != Path(name).name or not artwork_id or artwork_id != row['obra_pixiv']
                or folder != Path(folder).name or not ARTIST_ID.fullmatch(folder)):
            raise ValueError('A prévia contém um destino ou nome de arquivo inválido.')

    folders, _ = index_destination(destination, set())
    counts = Counter()
    for row in ready:
        item = source / row['arquivo']
        target = destination / row['pasta'] / item.name
        artist_id = ARTIST_ID.fullmatch(target.parent.name)[1]
        try:
            if not item.exists() and not item.is_symlink():
                counts['origem_ausente'] += 1
                continue
            if artist_id in folders and folders[artist_id] != [target.parent.name]:
                counts['pasta_alterada'] += 1
                continue
            if target.parent.is_symlink():
                raise OSError('A pasta do artista passou a ser um link.')
            target.parent.mkdir(parents=True, exist_ok=True)
            move_verified(item, target, (row['bytes'], row['mtime_ns']))
            counts['movidos'] += 1
        except FileExistsError:
            counts['destino_ocupado'] += 1
        except OSError as exc:
            counts['falhas'] += 1
            print(f'{item.name!r}: {exc}', file=sys.stderr)
            if exc.errno == errno.ENOSPC:
                print('Migração pausada por falta de espaço.', file=sys.stderr)
                break
    return counts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('pictures', type=Path, help='Pasta Pictures que contém ShaftImages e Shaft.')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--offline', action='store_true', help='Gera a prévia usando apenas dados locais.')
    mode.add_argument('--apply', action='store_true', help='Move somente os arquivos aprovados na prévia.')
    parser.add_argument('--state-dir', type=Path, default=Path.home() / '.cache' / 'rhea' / 'shaft',
                        help='Diretório para a prévia e o cache de autoria.')
    args = parser.parse_args()
    try:
        pictures = args.pictures.resolve(strict=True)
        checked_roots(pictures)
        state_dir = args.state_dir.resolve()
        if state_dir == pictures or pictures in state_dir.parents:
            raise ValueError('Escolha um diretório para a prévia fora de Pictures.')
        state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        plan_path = state_dir / 'previa.json'
        if args.apply:
            plan = json.loads(plan_path.read_text(encoding='utf-8'))
            counts = apply_plan(pictures, plan)
        else:
            with closing(sqlite3.connect(state_dir / 'autoria.sqlite3')) as db:
                plan = build_plan(pictures, db, offline=args.offline)
            write_plan(plan_path, plan)
            counts = Counter(row['estado'] for row in plan['arquivos'])
            print(f'Prévia: {plan_path}')
            if plan['pausa']:
                print(plan['pausa'], file=sys.stderr)

        for status, count in sorted(counts.items()):
            print(f'{status.replace("_", " ")}: {count}')
        return 1 if counts['falhas'] or (not args.apply and plan['pausa']) else 0
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error) as exc:
        print(f'Migração: {exc}', file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print('Migração interrompida.', file=sys.stderr)
        return 130


if __name__ == '__main__':
    sys.exit(main())
