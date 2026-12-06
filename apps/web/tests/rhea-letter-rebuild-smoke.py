"""Browser smoke test for the automatic letter rebuild, including MyAnimeList covers and file captions.

The real markup and panel modules are served from a temporary directory, with every API answer mocked by
synthetic data and the page clock controlled by Playwright. It proves that a Telegram wait counts down by
itself, resumes the pending read exactly once at the deadline, keeps the context when the operator switches
letters or leaves, places several series by alphabetical order without asking and authorizes the server queue with one click.

Environment:
  RHEA_LIBRARY_DIR  library directory to serve (default: this checkout).
  RHEA_SHOTS_DIR    where to write screenshots (default: none).
  RHEA_BASELINE=1   only reproduce the frozen countdown of the old interface and capture screenshots.
  RHEA_BROWSER_PATH optional Chromium executable.
"""
import functools
import json
import os
import re
import shutil
import tempfile
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

web = Path(__file__).resolve().parents[1]
library = Path(os.environ.get('RHEA_LIBRARY_DIR') or web / 'src' / 'rhea' / 'library')
shots = Path(os.environ['RHEA_SHOTS_DIR']) if os.environ.get('RHEA_SHOTS_DIR') else None
baseline = os.environ.get('RHEA_BASELINE') == '1'
# The mirrored hosts serve the same interface under their own API prefix (src/rhea/host.mjs).
API = re.search(r"api: '([^']+)'", (library.parent / 'host.mjs').read_text()).group(1)
if shots:
    shots.mkdir(parents=True, exist_ok=True)


def body(path):
    text = path.read_text()
    if text.startswith('---'):
        text = text.split('---', 2)[2]
    return re.sub(r'<(script|style)>.*?</\1>', '', text, flags=re.S)


markup = body(library / 'TelegramLibrary.astro')
markup = markup.replace('{endpoint}', f'"{API}/telegram-mtproto"').replace('{String(autoLoad)}', '"false"')
markup = markup.replace('{animeMetadataEndpoint}', f'"{API}/anime-metadata"')
markup = re.sub(r'\{letters\.map\(.*?</button>\)\}', '', markup, flags=re.S)
markup = markup.replace('<AnimeEnrichment />', body(library / 'AnimeEnrichment.astro'))
site = Path(tempfile.mkdtemp(prefix='rhea-letter-rebuild-'))
for item in library.glob('*.mjs'):
    shutil.copy(item, site / item.name)
shutil.copy(library / 'library.css', site / 'library.css')
for asset in ('blue-marble.webp', 'cmb-field.webp'):
    earth_asset = web / 'public' / 'rhea-ui' / 'earth' / asset
    if earth_asset.is_file():
        (site / 'rhea-ui' / 'earth').mkdir(parents=True, exist_ok=True)
        shutil.copy(earth_asset, site / 'rhea-ui' / 'earth')
# Library modules import ../host.mjs, which resolves to the site root.
shutil.copy(library.parent / 'host.mjs', site / 'host.mjs')
tokens = (':root{--color-surface:#fff;--color-text-primary:#111;--color-text-muted:#555;--color-outline:#888;'
          '--color-outline-variant:#ccc;--color-accent:#1d6fb8;--color-on-accent:#fff;--color-text-heading:#000}'
          'body{margin:0;font:16px system-ui}.editorial-action{border:1px solid var(--color-outline);background:var(--color-surface);'
          'color:var(--color-text-primary);border-radius:.4rem;font:inherit;min-height:44px}'
          '.relay-primary,.rhea-primary{background:var(--color-accent);color:var(--color-on-accent);border-color:var(--color-accent)}')
modules = ['preview', 'mtproto-panel', 'forum-panel', 'mirror-panel', 'anime-metadata-panel', 'anime-enrichment-panel', 'series-library-panel']
scripts = ''.join(f'<script type="module" src="/{name}.mjs"></script>' for name in modules if (site / f'{name}.mjs').exists())
(site / 'index.html').write_text(f'''<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/library.css"><style>{tokens}</style><main class="library-main">{markup}</main>{scripts}''')


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


server = ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=str(site)))
threading.Thread(target=server.serve_forever, daemon=True).start()
base = f'http://127.0.0.1:{server.server_port}'

# ---------------------------------------------------------------- synthetic fixture (no real names or files)
doc = lambda id, name: {'id': id, 'kind': 'document', 'filename': name, 'sizeBytes': 1_000_000}
KESTREL_TITLES = ('Acorn Aspen Birch Cedar Cherry Clover Coral Daisy Elm Fern Finch Hazel Holly Iris Ivy Juniper '
                  'Larch Lilac Lotus Maple Moss Olive Orchid Pine Rowan Sage Willow').split()
CURRENT_WORKS = [(f'Kestrel {title}', 8 if index < 17 else 7) for index, title in enumerate(KESTREL_TITLES)]
letter_k = []
next_id = 2001
for title, count in CURRENT_WORKS:
    for episode in range(1, count + 1):
        letter_k.append(doc(next_id, f'[Fixture] {title} - {episode:02d} [1080p].mkv'))
        next_id += 1
assert len(letter_k) == 206
requests = ([doc(1000 + n, f'[Fixture] Kanade Sky - {n:02d} [1080p].mkv') for n in range(1, 24)] +
            [doc(1100 + n, f'[Fixture] Kotone Field S02E{n:02d} [1080p].mkv') for n in range(1, 15)] +
            [doc(1200 + n, f'[Fixture] Tsuki ga Kirei - {n:02d} [720p].mkv') for n in range(1, 3)])
letter_t = [doc(3001, '[Fixture] Tapestry - 01 [BD].mkv'), doc(3002, '[Fixture] Tapestry - 02 [BD].mkv')]
TOPICS = {1: requests, 30: letter_k, 9: letter_t, 31: [], 41: []}
PAGES = {1: 20, 30: 100, 9: 100}

calls = []
lookups = []
infoanime = []
held = []
state = {}


def fresh_state(**changes):
    state.clear()
    state.update({'waits': {}, 'fail': {}, 'hold': set(), 'backup_closed': False, 'lookup': {},
                  'lookup_waits': {}, 'lookup_hold': set(),
                  # Writing opens only after the MyAnimeList import brought entries: every fixture work has one by default.
                  'mal_binding': True, 'lookup_echo': True,
                  # A reference is always present in the Drive; most fixture files are simply not listed in it.
                  'reference': '# Animes\n## Unlisted Fixture\n- `[Fixture] Unlisted Fixture - 01 [1080p] [0000FFFF]`\n' +
                               '## Kanade Sky\n[Fixture] Kanade Sky - 01 [1080p]\n'})
    state.update(changes)
    calls.clear(); lookups.clear(); infoanime.clear(); held.clear()


def page_of(topic, cursor):
    posts = sorted(TOPICS[topic], key=lambda post: -post['id'])
    size = PAGES.get(topic, 100)
    start = int(cursor[1:]) if cursor else 0
    chunk = posts[start:start + size]
    following = 'p' + str(start + size) if start + size < len(posts) else None
    return {'state': 'forum_page', 'forum': {'next': following, 'topicId': topic, 'channelId': '22222', 'posts': chunk}}


def respond(route):
    request = route.request
    url = request.url
    if '/telegram-reference' in url:
        assert request.method == 'GET'
        if 'reference' in state:
            route.fulfill(body=state['reference'], content_type='text/plain; charset=utf-8')
        else:
            route.fulfill(status=404, json={'code': 'reference_missing'})
        return
    if '/infoanime' in url:
        query = dict(re.findall(r'[?&]([a-z]+)=([^&]*)', url))
        infoanime.append(query.get('op'))
        if query.get('op') == 'fansubs':
            route.fulfill(json={'state': 'fansubs', 'fansubs': ['Fixture']})
        elif query.get('op') == 'search':
            route.fulfill(json={'state': 'works', 'works': []})
        else:
            route.fulfill(status=404, json={'state': 'invalid_request'})
        return
    if '/anime-metadata' in url and request.method == 'GET':
        if state.get('mal_probe_offline'):
            route.fulfill(status=503, json={'state': 'unavailable'})
        else:
            route.fulfill(json={'malConfigured': bool(state.get('mal_binding'))})
        return
    if '/anime-metadata' in url:
        data = request.post_data_json
        lookups.append(data)
        provider = data.get('provider', 'anilist')
        if provider == 'mal' and not data.get('malClientId') and not state.get('mal_binding'):
            route.fulfill(status=503, json={'state': 'provider_unconfigured'})
            return
        if 'malId' in data:
            route.fulfill(json={'state': 'candidates', 'candidates': [{'id': data['malId'],
                'provider': 'mal', 'relations': []}]})
            return
        key = (provider, data.get('title'))
        if key in state['lookup_hold']:
            state['lookup_hold'].discard(key)
            held.append((route, key))
            return
        wait = state['lookup_waits'].pop(key, None)
        if wait is not None:
            route.fulfill(status=429, json={'state': 'rate_limited', **({'retryAfter': wait} if wait else {})})
            return
        if state.get('lookup_echo'):
            # A provider entry titled exactly like the query: one per work, as a well-curated database would.
            title = data.get('title')
            route.fulfill(json={'state': 'candidates', 'candidates': [{'id': 9000 + len(lookups), 'provider': provider,
                'titles': [title], 'format': 'TV', 'year': 2020, 'episodes': 26,
                'cover': 'https://cdn.myanimelist.net/images/anime/1/1234.jpg',
                **({'studios': [], 'genres': []} if state.get('lookup_sparse') else {'studios': ['Fixture Studio'], 'genres': ['Drama']})}]})
            return
        answer = state['lookup'].get(key) or state['lookup'].get(provider)
        status, payload = answer if answer else (200, {'state': 'candidates', 'candidates': []})
        route.fulfill(status=status, json=payload)
        return
    operation = re.search(r'op=([a-z]+)', url).group(1)
    data = request.post_data_json if request.post_data else {}
    if operation == 'rebuildcheckstatus':
        assert request.method == 'GET'
        if state.get('saved_check'):
            route.fulfill(json={'state': 'rebuild_check_status', 'check': state['saved_check']})
        else:
            route.fulfill(json={'state': 'rebuild_check_idle'})
        return
    if operation == 'rebuildcheckcancel':
        assert request.method == 'POST' and data == {'run': state['saved_check']['run'], 'confirm': True}
        calls.append((operation, None, None))
        state['saved_check']['phase'] = 'cancelled'
        route.fulfill(json={'state': 'rebuild_check_cancelled', 'check': state['saved_check']})
        return
    if operation == 'rebuildcheck':
        assert request.method == 'POST' and 'confirm' not in data
        operation = 'rebuildpreview'
        data = data['selection']
    key = (operation, data.get('topicId') or data.get('scope'), data.get('cursor'))
    calls.append(key)
    if key in state['hold']:
        state['hold'].discard(key)
        held.append((route, key))
        return
    wait = state['waits'].pop(key, None)
    if wait is not None:
        route.fulfill(status=429, json={'state': 'rate_limited', **({'retryAfter': wait} if wait else {})})
        return
    failure = state['fail'].pop(key, None)
    if failure:
        route.fulfill(status=failure[0], json={'state': failure[1]})
        return
    if operation == 'status':
        route.fulfill(json={'state': 'connected'})
    elif operation == 'rebuildsuspend':
        assert data == {'job': 'a' * 64, 'confirm': True}
        state['live_activity'].update(phase='suspended', canResume=True)
        route.fulfill(status=202, json={'state': 'rebuild_suspend_requested'})
    elif operation == 'rebuildinspect':
        assert data == {'letter': 'K', 'topicId': 31}
        route.fulfill(json={'state': 'rebuild_inspect',
            'report': {'expected': 243, 'local': {'recorded': 243, 'present': 242, 'missing': [2003], 'extra': 0},
                       'backup': {'recorded': 243, 'present': 243, 'missing': [], 'extra': 0}}})
    elif operation == 'rebuildcancel':
        assert request.method == 'POST' and data == {'job': 'a' * 64, 'confirm': True}
        state['live_activity']['phase'] = 'cancelling'
        route.fulfill(status=202, json={'state': 'rebuild_cancel_requested'})
    elif operation == 'rebuildresume':
        assert request.method == 'POST' and data == {'job': 'a' * 64, 'confirm': True}
        state['live_activity']['phase'] = 'running'
        route.fulfill(status=202, json={'state': 'rebuild_resume_requested'})
    elif operation == 'rebuildaudit':
        assert data['replacementTopicId'] == 31 and data['currentTopicId'] == 30 and data['sourceTopicId'] == 1
        assert 'backupTopicId' not in data and data['ids'] and data['order']
        state['audit_input'] = data
        route.fulfill(json={'state': 'rebuild_audit', 'audit': state['reverse_audit']})
    elif operation == 'rebuildpromote':
        assert data == {'topicId': 44, 'confirm': True}
        del state['live_activity']['repairOfTopicId']
        route.fulfill(json={'state': 'rebuild_promoted'})
    elif operation == 'rebuildqueue' and state.get('live_activity'):
        route.fulfill(json={'state': 'rebuild_queue', 'activity': state['live_activity'],
                           **({'selection': state['catalog_plan']} if state.get('catalog_plan') else {})})
    elif operation == 'rebuildstatus' and state.get('catalog_plan'):
        assert data == state['catalog_plan']
        route.fulfill(json={'state': 'mirror_done', 'mirror': state.get('receipt', {'total': 1,
            'localCopies': [{'sourceId': 3001, 'destinationId': 4100}],
            'copies': [{'sourceId': 3001, 'destinationId': 8100}]})})
    elif operation == 'catalogcaptions':
        raise AssertionError('Reconstruction must preserve the original Telegram captions')
    elif operation == 'forumtopics':
        if data.get('scope') == 'backup':
            route.fulfill(json={'state': 'forum_topics', 'forum': {'next': None, 'channelId': '11111', 'scope': 'backup', 'topics': [
                {'id': 80, 'title': 'Letra "K"', 'closed': state['backup_closed']}, {'id': 81, 'title': 'Letra "T"'},
                *state.get('backup_topics', [])]}})
        else:
            route.fulfill(json={'state': 'forum_topics', 'forum': {'next': None, 'channelId': '22222', 'topics': [
                {'id': 1, 'title': 'Requests'}, {'id': 30, 'title': 'Letter K'}, {'id': 31, 'title': 'Letter K [NEW]'},
                {'id': 9, 'title': 'Letter T'}, {'id': 41, 'title': 'Letter T [NEW]'},
                *state.get('local_topics', [])]}})
    elif operation == 'rebuilddestinations':
        assert request.method == 'POST'
        if data['target'] == 'repair':
            assert data == {'letter': 'K', 'target': 'repair', 'repairOfTopicId': 31}
            route.fulfill(json={'state': 'rebuild_topic_ready', 'channelId': '22222',
                                'topic': {'id': 44, 'title': 'Letter K [NEW] [REPAIR 31]'}})
            return
        if data['letter'] == '#':
            target = data['target']
            assert target in ('replacement', 'backup') and target not in state['numeric_destinations']
            state['numeric_destinations'].append(target)
            channel, topic_id, title = ('22222', 45, 'Numbers 0-9 [NEW]') if target == 'replacement' else ('11111', 85, 'Numbers 0-9')
            route.fulfill(json={'state': 'rebuild_topic_ready', 'channelId': channel, 'topic': {'id': topic_id, 'title': title}})
            return
        if data['target'] == 'replacement':
            assert data['letter'] == 'C'
            if state.get('local_blocked'):
                route.fulfill(status=409, json={'state': 'rebuild_topic_blocked', 'reason': 'permission'})
                return
            route.fulfill(json={'state': 'rebuild_topic_ready', 'channelId': '22222',
                                'topic': {'id': 42, 'title': 'Letter C [NEW]'}})
            return
        assert data == {'letter': 'K', 'target': 'backup'}
        if state.get('backup_occupied'):
            route.fulfill(status=409, json={'state': 'rebuild_topic_blocked', 'reason': 'occupied'})
        else:
            assert state['backup_closed']
            state['backup_closed'] = False
            route.fulfill(json={'state': 'rebuild_topic_ready', 'channelId': '11111',
                                'topic': {'id': 80, 'title': 'Letra "K"'}})
    elif operation == 'forumpage':
        if data['topicId'] == 1 and data['cursor'] and state.get('requests_history_unavailable'):
            route.fulfill(status=503, json={'state': 'unavailable'})
            return
        route.fulfill(json=page_of(data['topicId'], data.get('cursor')))
    elif operation == 'rebuildqueue' and state.get('saved_plan'):
        route.fulfill(json={'state': 'rebuild_queue', 'selection': state['saved_plan']})
    elif operation == 'rebuildpreview':
        if state.get('detached_check'):
            check = state.setdefault('saved_check', {'id': 'f' * 64, 'letter': data['letter'], 'phase': 'checking'})
            if check['phase'] == 'checking':
                route.fulfill(status=202, json={'state': 'rebuild_check', 'check': check})
                return
        current = data['currentTopicId']
        order = data['order']
        inserts = {post['id']: 2_147_483_647 - i for i, post in
                   enumerate(item for item in data.get('publications', []) if item['kind'] == 'insert')}
        assert sorted(order) == sorted([post['id'] for post in TOPICS.get(current, [])] + data['ids'])
        if state.get('reverse_audit'):
            assert data == {**state['audit_input'], 'repairOfTopicId': 31, 'replacementTopicId': 44}
        if state.get('empty_current'):
            assert data['useCurrentTopic'] and current is None and data['replacementTopicId'] == 30
            assert data['backupTopicId'] == 80 and len(data['ids']) == 37
        if state.get('preview_login'):
            route.fulfill(status=302, headers={'Location': '/login'})
            return
        if state.get('preview_unavailable'):
            route.fulfill(status=503, content_type='text/html', body='<h1>Reader unavailable</h1>')
            return
        if state.get('preview_missing_backup'):
            route.fulfill(status=409, json={'state': 'mirror_ineligible',
                'issue': {'side': 'destination', 'code': 'topic_missing'}})
            return
        if state.get('occupied'):
            route.fulfill(status=409, json={'state': 'mirror_ineligible', 'occupied': state['occupied'],
                'issue': {'side': state['occupied'][0], 'code': 'destination_not_empty',
                          **({'detail': 'archived_rebuild'} if state.get('archived_copy') else {})}})
            return
        if state.get('recover_existing'):
            state['saved_plan'] = {**data, 'order': list(reversed(order))}
            route.fulfill(status=409, json={'state': 'mirror_recovery',
                'issue': {'side': 'journal', 'code': 'rebuild_pending'}})
            return
        state['verified_order'] = order
        state['publications'] = data.get('publications', [])
        state['destination_order'] = [item for id in order for item in ([inserts[id], id] if id in inserts else [id])]
        targets = {'localDestination': 'Tópico [NEW]'} if data.get('backupTopicId') else {}
        expires_at = state.pop('preview_expires_at', None)
        approval = 'renewed' if state.get('preview_expired') else 'fixture'
        route.fulfill(json={'state': 'mirror_preview', 'mirror': {
            'approval': approval, 'source': 'Origem', 'destination': 'Destino', **targets,
            **({'expiresAt': expires_at} if expires_at is not None else {}),
            'posts': [{'id': id, 'label': 'Publicação'} for id in state['destination_order']]}})
    elif operation == 'rebuildstatus' and state.get('recover_existing'):
        assert data == state['saved_plan']
        verified = [{'sourceId': id, 'destinationId': 4000 + i} for i, id in enumerate(data['order'][:8])]
        route.fulfill(status=409, json={'state': 'mirror_recovery',
            'issue': {'side': 'local', 'code': 'receipt_unconfirmed', 'postId': data['order'][8]},
            'mirror': {'total': len(data['order']), 'copies': [], 'localCopies': verified}})
    elif operation in ('rebuildapprove', 'rebuildstatus'):
        assert state.get('execute') and data['order'] == state['verified_order']
        assert data.get('publications', []) == state['publications']
        if operation == 'rebuildapprove':
            assert data['confirm']
            if state.get('preview_expired') and data['approval'] == 'fixture':
                route.fulfill(status=409, json={'state': 'mirror_changed'})
                return
            assert data['approval'] == ('renewed' if state.get('preview_expired') else 'fixture')
            route.fulfill(json={'state': 'mirror_progress', 'queued': True, 'mirror': {
                'total': len(state['destination_order']), 'copies': [], 'localCopies': []}})
            return
        if state.pop('copy_wait', False):
            route.fulfill(status=429, json={'state': 'rate_limited', 'retryAfter': 7})
            return
        receipts = [{'sourceId': id, 'destinationId': 4000 + i} for i, id in enumerate(state['destination_order'])]
        route.fulfill(json={'state': 'mirror_done', 'mirror': {
            'total': len(receipts), 'copies': receipts, 'localCopies': receipts}})
    elif operation == 'rebuildcleanuppreview':
        assert data == {'letter': 'K', 'source': 'both'}
        route.fulfill(json={'state': 'rebuild_cleanup_preview', 'letter': 'K', 'approval': 'cleanup-fixture',
                            'topics': [{'id': 1, 'title': 'Requests', 'ids': [2024]},
                                       {'id': 30, 'title': 'Letter K', 'ids': [2051]}]})
    elif operation == 'rebuildcleanup':
        assert data == {'approval': 'cleanup-fixture', 'confirm': True}
        route.fulfill(json={'state': 'rebuild_cleanup_done', 'deleted': 2, 'total': 2})
    else:
        route.fulfill(status=404, json={'state': 'unexpected'})


def telegram(topic=None, operation='forumpage'):
    return [call for call in calls if call[0] == operation and (topic is None or call[1] == topic)]


def copies():
    return [call for call in calls if call[0].startswith('organize') or call[0].startswith('mirror') or call[0] in ('rebuildapprove', 'rebuildnext')]


def no_overflow(page, label):
    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), 'horizontal overflow at ' + label


def snap(page, name):
    if shots:
        page.screenshot(path=str(shots / f'{name}.png'), full_page=False)


def snap_element(page, selector, name):
    if shots:
        page.locator(selector).screenshot(path=str(shots / f'{name}.png'))


def launch(playwright, viewport={'width': 390, 'height': 844}, mobile=True):
    # This fixture serves raw browser modules without a bundler. Exercise the 2D fallback here.
    flags = ['--disable-webgl']
    if os.environ.get('RHEA_BROWSER_PATH'):
        flags.append('--single-process')
    browser = playwright.chromium.launch(executable_path=os.environ.get('RHEA_BROWSER_PATH'), args=flags)
    context = browser.new_context(viewport=viewport, is_mobile=mobile, has_touch=mobile, reduced_motion='reduce')
    context.route(f'**{API}/**', respond)
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.clock.install(time=1_800_000_000)  # seconds
    return browser, page, errors


def advance_until(page, condition, limit=240):
    for _ in range(limit):
        if condition():
            return
        page.clock.run_for(500)
        page.wait_for_timeout(20)


def import_done(page):
    button = page.locator('#enrich-write-authorize')
    advance_until(page, lambda: button.is_visible() and button.is_enabled())
    expect(button).to_be_enabled()


def open_requests(page):
    page.goto(base)
    # Showing the tab is also what asks the server whether MyAnimeList is configured.
    page.locator('[data-rhea-telegram-library]').dispatch_event('rhea:telegram-show')
    page.locator('#forum-reference').click()
    expect(page.locator('#forum-reference-status')).to_contain_text('Referência de nomes em uso')
    expect(page.locator('#forum-organize')).to_be_visible()
    page.locator('#forum-organize').click()
    expect(page.locator('#enrich-letter-options')).to_contain_text('Letra K')
    # From here on, time only moves when the test moves it.
    now = page.evaluate('Date.now()')
    page.clock.pause_at((now + 1_000) / 1000)
    return now + 1_000


def set_hidden(page, hidden):
    page.evaluate("""hidden => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => hidden ? 'hidden' : 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    }""", hidden)


countdown = lambda page: page.locator('#enrich-rebuild-wait-timer')
report = {}


def scenario_letter_k(playwright, viewport, mobile, label):
    fresh_state(waits={('forumpage', 30, None): 12})
    browser, page, errors = launch(playwright, viewport, mobile)
    start = open_requests(page)
    page.get_by_role('button', name='Organizar letra K').click()
    expect(page.locator('#enrich-rebuild')).to_be_visible()
    expect(page.locator('#enrich-current-inventory')).to_have_text('A leitura de Letter K está em pausa.')
    expect(countdown(page)).to_have_text('Retomada automática em 00:12')
    before = len(telegram())
    rpc = lambda: len([call for call in calls if call[0] != 'status'])
    report['telegram_rpc_before_wait'] = rpc()
    # Requests was already read to the end when the letters were counted; the pause holds the letter and backup.
    expect(page.locator('#enrich-rebuild-wait-status')).to_have_text(
        'O Telegram pediu uma pausa. A RHEA retoma sozinha ao fim da espera: Letter K e backup.')
    expect(page.locator('#enrich-inventory-alert')).to_be_hidden()
    expect(page.locator('#enrich-backup-status')).to_have_text('A conferência do backup está em pausa.')
    assert not page.locator('#enrich-rebuild-review').is_visible(), 'no manual "build preview" button in the normal path'
    snap(page, f'{label}-1-wait-12')
    if label == 'mobile':
        snap_element(page, '#enrich-rebuild', 'mobile-rebuild-wait-12-section')
    # The ticks never move focus or redraw the panel.
    page.locator('#enrich-rebuild-title').focus()
    page.clock.run_for(5_000)
    expect(countdown(page)).to_have_text('Retomada automática em 00:07')
    expect(page.locator('#enrich-rebuild-title')).to_be_focused()
    snap(page, f'{label}-2-wait-07')
    # Suspension: the tab sleeps 4 s without timers; on return the value comes from the clock.
    set_hidden(page, True)
    page.clock.set_system_time((start + 9_000) / 1000)
    set_hidden(page, False)
    expect(countdown(page)).to_have_text('Retomada automática em 00:03')
    assert len(telegram()) == before, ('no Telegram call before the deadline', calls)

    assert not lookups
    page.clock.run_for(3_000)
    expect(page.locator('#enrich-rebuild-wait')).to_be_hidden()
    expect(page.locator('#enrich-rebuild-summary')).to_be_visible()
    expect(page.locator('#enrich-current-inventory')).to_be_empty()
    expect(page.locator('#enrich-inventory-alert')).to_be_hidden()
    expect(page.locator('#enrich-review-backup-topic li')).to_have_count(1)
    letter_reads = [call for call in telegram(30)]
    assert letter_reads == [('forumpage', 30, None), ('forumpage', 30, None), ('forumpage', 30, 'p100'), ('forumpage', 30, 'p200')], letter_reads
    report['telegram_rpc_during_wait'] = 0
    report['telegram_rpc_after_wait'] = rpc() - report['telegram_rpc_before_wait']
    report['letter_k_reads'] = letter_reads

    expect(page.locator('#enrich-plan-counts li')).to_have_text(['29 blocos de obras', '243 publicações'])
    import_done(page)
    expect(page.locator('#enrich-publish-status')).to_contain_text('272 publicações por destino')
    expect(page.locator('#enrich-publish-dialog')).to_be_hidden()
    assert state['verified_order'] == [post['id'] for post in requests[:23]] + [post['id'] for post in letter_k] + [post['id'] for post in requests[23:37]]
    assert copies() == [], calls
    snap(page, f'{label}-3-ready')
    no_overflow(page, label)
    assert not errors, errors
    browser.close()


def scenario_execute(playwright):
    fresh_state(execute=True, copy_wait=True)
    browser, page, errors = launch(playwright)
    open_requests(page)
    page.get_by_role('button', name='Organizar letra K').click()
    approve = page.get_by_role('button', name='Autorizar escrita')
    assert copies() == [], calls
    import_done(page)
    approve.click()
    expect(approve).to_be_disabled()
    expect(page.get_by_role('button', name='Refazer escrita')).to_be_disabled()
    expect(page.locator('#enrich-progress-local-text')).to_contain_text('0 de 272 verificadas')
    page.clock.run_for(2_100)
    expect(page.locator('#enrich-publish-wait')).to_contain_text('00:07')
    assert [call[0] for call in copies()] == ['rebuildapprove'], calls
    assert len(telegram(operation='rebuildstatus')) == 1
    page.reload()
    page.locator('[data-rhea-telegram-library]').dispatch_event('rhea:telegram-show')
    expect(page.locator('#enrich-publish-wait')).to_be_visible()
    expect(page.locator('#enrich-publish-reopen')).to_be_hidden()
    page.clock.run_for(8_000)
    expect(page.locator('#enrich-publish-status')).to_contain_text('Cópia concluída')
    expect(page.get_by_role('progressbar', name='Tópico [NEW]', exact=True)).to_be_visible()
    expect(page.get_by_role('progressbar', name='Backup', exact=True)).to_be_visible()
    expect(page.locator('#enrich-progress-local-text')).to_have_text('272 de 272 verificadas · concluído')
    expect(page.locator('#enrich-progress-backup-text')).to_have_text('272 de 272 verificadas · concluído')
    assert [call[0] for call in copies()] == ['rebuildapprove'], calls
    assert len(telegram(operation='rebuildstatus')) == 2
    expect(page.locator('#enrich-cleanup-dialog')).to_be_hidden()
    page.locator('#enrich-cleanup-after-copy').click()
    expect(page.locator('#enrich-cleanup-letter')).to_have_value('K')
    expect(page.locator('#enrich-cleanup-letter')).to_be_focused()
    page.locator('#enrich-cleanup-source').select_option('both')
    page.locator('#enrich-cleanup-preview').click()
    expect(page.locator('#enrich-cleanup-dialog')).to_be_visible()
    expect(page.locator('#enrich-cleanup-topics')).to_contain_text('Requests')
    expect(page.locator('#enrich-cleanup-topics')).to_contain_text('Letter K')
    assert not telegram(operation='rebuildcleanup')
    page.locator('#enrich-cleanup-submit').click()
    expect(page.locator('#enrich-cleanup-status')).to_contain_text('2 exclusões confirmadas')
    assert len(telegram(operation='rebuildcleanup')) == 1
    assert not errors, errors
    browser.close()


def scenario_recover_existing(playwright):
    fresh_state(recover_existing=True)
    browser, page, errors = launch(playwright)
    open_requests(page)
    page.get_by_role('button', name='Organizar letra K').click()
    advance_until(page, lambda: bool(telegram(operation='rebuildstatus')))
    expect(page.locator('#enrich-publish-status')).to_contain_text('no tópico [NEW]')
    expect(page.locator('#enrich-progress-local-text')).to_contain_text('8 de 243 verificadas')
    expect(page.locator('#enrich-write-authorize')).to_be_disabled()
    assert not copies(), calls
    assert not errors, errors
    browser.close()


def scenario_visible_queue(playwright):
    fresh_state(live_activity={'phase': 'running', 'letter': 'K', 'total': 243, 'local': 80, 'backup': 0})
    browser, page, errors = launch(playwright)
    open_requests(page)
    page.locator('[data-rhea-telegram-library]').dispatch_event('rhea:telegram-show')
    panel = page.locator('#enrich-activity')
    expect(panel).to_be_visible()
    expect(panel.get_by_role('status')).to_have_text('Letra K · Reconstrução em andamento na nuvem. Pode fechar esta aba.')
    expect(panel.locator('#enrich-activity-local-text')).to_have_text('Letter K [NEW] · 80 de 243 verificadas')
    page.get_by_role('button', name='Organizar letra T').click()
    expect(page.locator('#enrich-rebuild-targets')).to_contain_text('Letter T [NEW]')
    expect(panel.get_by_role('status')).to_have_text('Letra K · Reconstrução em andamento na nuvem. Pode fechar esta aba.')
    expect(page.locator('#enrich-write-authorize')).to_be_disabled()
    state['live_activity'].update(local=243, backup=17)
    page.clock.run_for(4100)
    expect(panel.locator('#enrich-activity-backup-text')).to_have_text('Backup · Letter K · 17 de 243 verificadas')
    assert not copies() and not telegram(operation='rebuildpreview'), calls
    state['live_activity'].update(phase='waiting', retryAt=page.evaluate('Date.now()') + 30_000)
    page.clock.run_for(4200)
    expect(panel.get_by_role('status')).to_contain_text('O leitor guarda o progresso')
    expect(panel.get_by_role('timer')).to_contain_text('Retomada em')
    link = panel.get_by_role('link', name='Conferir no Telegram')
    expect(link).to_be_hidden()
    state['live_activity'].update(phase='done', local=243, backup=243,
                                  destination={'channelId': '22222', 'topicId': 31})
    page.clock.run_for(8200)
    expect(link).to_have_attribute('href', 'https://t.me/c/22222/31')
    expect(link).to_be_visible()
    expect(page.locator('#enrich-write-telegram')).to_be_hidden()
    state['live_activity'] = {'phase': 'legacy'}
    page.clock.run_for(4200)
    expect(panel.get_by_role('status')).to_contain_text('registro antigo sem identificação')
    expect(panel.locator('#enrich-activity-counts')).to_be_hidden()
    expect(link).to_be_hidden()
    assert not errors, errors
    browser.close()


def scenario_reconnect_queue(playwright):
    unavailable = ('rebuildqueue', None, None)
    fresh_state(fail={unavailable: (503, 'unavailable')},
                live_activity={'phase': 'running', 'letter': 'K', 'total': 243, 'local': 80, 'backup': 0})
    browser, page, errors = launch(playwright)
    open_requests(page)
    panel = page.locator('#enrich-activity')
    expect(panel).to_have_attribute('data-phase', 'unavailable')
    page.clock.run_for(4100)
    expect(panel.locator('#enrich-activity-local-text')).to_have_text('Letter K [NEW] · 80 de 243 verificadas')

    state['fail'][unavailable] = (503, 'unavailable')
    page.clock.run_for(4100)
    expect(panel.get_by_role('status')).to_contain_text('último confirmado')
    expect(panel.locator('#enrich-activity-local-text')).to_have_text('Letter K [NEW] · 80 de 243 verificadas')
    state['live_activity'].update(local=126)
    page.evaluate("window.dispatchEvent(new Event('online'))")
    expect(panel.locator('#enrich-activity-local-text')).to_have_text('Letter K [NEW] · 126 de 243 verificadas')

    page.evaluate('localStorage.clear()')
    state['live_activity'].update(local=243, backup=28)
    page.reload()
    page.locator('[data-rhea-telegram-library]').dispatch_event('rhea:telegram-show')
    expect(panel.locator('#enrich-activity-backup-text')).to_have_text('Backup · Letter K · 28 de 243 verificadas')
    assert not copies(), calls
    assert not errors, errors
    browser.close()


def scenario_suspend_and_inspect(playwright):
    fresh_state(live_activity={'phase': 'running', 'letter': 'K', 'total': 243,
                               'local': 80, 'backup': 0, 'job': 'a' * 64})
    browser, page, errors = launch(playwright)
    page.goto(base)
    page.locator('[data-rhea-telegram-library]').dispatch_event('rhea:telegram-show')
    panel = page.locator('#enrich-activity')
    suspension = panel.get_by_role('button', name='Suspender operação')
    expect(suspension).to_be_enabled()
    suspension.click()
    expect(panel.get_by_role('status').first).to_contain_text('Operação suspensa')
    expect(suspension).to_be_hidden()
    expect(panel.get_by_role('button', name='Verificar e retomar')).to_be_enabled()
    page.reload()
    page.locator('[data-rhea-telegram-library]').dispatch_event('rhea:telegram-show')
    expect(panel).to_have_attribute('data-phase', 'suspended')
    card = page.get_by_role('region', name='Conferir letras já escritas')
    expect(card).to_be_visible()
    card.get_by_role('combobox').select_option(label='Letter K [NEW]')
    card.get_by_role('button', name='Conferir registros da cópia').click()
    expect(card.get_by_text('242 de 243 publicações previstas presentes', exact=True)).to_be_visible()
    expect(card.get_by_text('1 publicação registrada ausente', exact=True)).to_be_visible()
    expect(card.get_by_text('243 de 243 publicações previstas presentes', exact=True)).to_be_visible()
    card.get_by_role('button', name='Comparar com as origens').click()
    expect(page.get_by_role('heading', name='Conferir Letter K [NEW]')).to_be_visible()
    expect(page.get_by_role('region', name='Conferência inversa')).to_be_visible()
    assert not copies() and not telegram(operation='rebuilddestinations'), calls
    assert not errors, errors
    browser.close()


def scenario_follow_and_cancel_check(playwright):
    fresh_state(saved_check={'id': 'a' * 64, 'run': 'b' * 64, 'letter': 'K', 'phase': 'checking'},
                fail={('inventory', None, None): (409, 'busy')})
    browser, page, errors = launch(playwright)
    try:
        page.goto(base)
        page.locator('[data-rhea-telegram-library]').dispatch_event('rhea:telegram-show')
        reader = page.locator('section[aria-labelledby="mtproto-title"]')
        reader.get_by_role('button', name='Ler histórico').click()
        expect(reader.get_by_role('status')).to_contain_text('O leitor está ocupado')
        reader.get_by_role('button', name='Acompanhar operação').click()
        panel = page.locator('#enrich-check')
        expect(panel.get_by_role('heading')).to_be_focused()
        expect(panel.get_by_role('status').first).to_contain_text('Letra K')
        panel.get_by_role('button', name='Cancelar conferência').click()
        expect(panel.get_by_role('status').first).to_contain_text('Conferência cancelada')
        expect(reader.get_by_role('button', name='Acompanhar operação')).to_be_hidden()
        expect(reader.get_by_role('button', name='Desconectar Telegram')).to_be_visible()
        assert len(telegram(operation='rebuildcheckcancel')) == 1
        assert not telegram(operation='disconnect') and not telegram(operation='rebuildcancel') and not copies()
        assert not errors, errors
    finally:
        browser.close()


def scenario_cancel_queue(playwright, viewport, mobile, label):
    fresh_state(live_activity={'phase': 'running', 'letter': 'K', 'total': 243, 'local': 80, 'backup': 0,
                               'job': 'a' * 64, 'estimate': 180, 'io': {'read': 12, 'write': 28}})
    browser, page, errors = launch(playwright, viewport, mobile)
    page.goto(base)
    page.locator('[data-rhea-telegram-library]').dispatch_event('rhea:telegram-show')
    panel = page.locator('#enrich-activity')
    expect(panel).to_have_attribute('data-featured', '')
    expect(panel.get_by_role('heading', name='Reconstrução no Telegram')).to_be_in_viewport()
    assert panel.evaluate("(panel) => panel.nextElementSibling.matches('#library-flow')")
    expect(panel.locator('#enrich-activity-status')).to_contain_text('Letra K · Reconstrução em andamento na nuvem. Pode fechar esta aba.')
    expect(panel.locator('#enrich-activity-estimate')).to_contain_text('cerca de 3 min')
    expect(panel.locator('#enrich-activity-read-text')).to_have_text('12')
    expect(panel.locator('#enrich-activity-write-text')).to_have_text('28')
    expect(panel.locator('#enrich-activity-percent')).to_have_text('16%')
    figure = panel.locator('#enrich-activity-earth')
    orbit = figure.locator('canvas')
    scale = figure.get_by_role('button', name='Escala real')
    expect(figure.locator('[data-solar-controls]')).to_be_hidden()
    expect(orbit).to_be_visible()
    orbit.scroll_into_view_if_needed()
    expect(orbit).to_be_in_viewport()
    page.wait_for_timeout(100)
    frozen = orbit.evaluate('(canvas) => canvas.toDataURL()')
    page.clock.run_for(700)
    assert orbit.evaluate('(canvas) => canvas.toDataURL()') == frozen
    scale.click()
    expect(scale).to_have_attribute('aria-pressed', 'true')
    expect(figure).to_contain_text('Raios e distância à mesma escala')
    assert orbit.evaluate('(canvas) => canvas.toDataURL()') != frozen
    scale.click()
    page.emulate_media(reduced_motion='no-preference')
    page.wait_for_timeout(100)
    page.clock.run_for(900)
    first = orbit.evaluate('(canvas) => canvas.toDataURL()')
    page.clock.run_for(900)
    assert orbit.evaluate('(canvas) => canvas.toDataURL()') != first
    page.emulate_media(reduced_motion='reduce')
    expect(panel.locator('#enrich-activity-local-text')).to_have_text('Letter K [NEW] · 80 de 243 verificadas')
    expect(panel.locator('#enrich-activity-backup-text')).to_have_text('Backup · Letter K · 0 de 243 verificadas')
    no_overflow(page, label + ' activity')
    snap_element(page, '#enrich-activity', label + '-activity')

    state['live_activity'] = {**state['live_activity'], 'phase': 'waiting', 'retryAt': 1_800_000_015_000,
                              'io': {'read': 18, 'write': 28}}
    page.clock.run_for(4200)
    expect(panel).to_have_attribute('data-phase', 'waiting')
    expect(panel.locator('#enrich-activity-read-text')).to_have_text('18')
    timer = panel.get_by_role('timer')
    expect(timer).to_contain_text('Retomada em')
    before = timer.inner_text()
    page.clock.run_for(2000)
    expect(timer).not_to_have_text(before)
    # Axial rotation is independent of the verified copy progress.
    expect(panel.locator('#enrich-activity-percent')).to_have_text('16%')

    open_requests(page)
    page.locator('[data-rhea-telegram-library]').dispatch_event('rhea:telegram-show')
    page.get_by_role('button', name='Organizar letra T').click()
    expect(panel.locator('#enrich-activity-status')).to_contain_text('Letra K')
    expect(page.locator('#enrich-rebuild-targets')).to_contain_text('Letter T [NEW]')
    panel.get_by_role('button', name='Cancelar reconstrução').click()
    confirm = page.get_by_role('dialog', name='Cancelar a reconstrução da letra K?')
    expect(confirm).to_be_visible()
    assert not telegram(operation='rebuildcancel')
    confirm.get_by_role('button', name='Cancelar reconstrução').click()
    expect(panel.locator('#enrich-activity-status')).to_contain_text('Cancelamento solicitado')
    state['live_activity'] = {'phase': 'idle'}
    page.clock.run_for(4200)
    expect(panel).to_have_attribute('data-phase', 'idle')
    expect(panel.locator('#enrich-activity-io')).to_be_hidden()
    expect(panel.locator('#enrich-activity-feedback')).to_contain_text('Você já pode iniciar outra reconstrução')
    import_done(page)
    assert len(telegram(operation='rebuildcancel')) == 1 and not copies(), calls
    assert not errors, errors
    browser.close()


def scenario_resume_queue(playwright):
    fresh_state(live_activity={'phase': 'stopped', 'letter': 'T', 'total': 413, 'local': 55, 'backup': 0,
                               'job': 'a' * 64, 'canResume': True,
                               'issue': {'side': 'local', 'code': 'destination_changed', 'detail': 'different_ids',
                                         'unexpectedCount': 2, 'postId': 777}})
    browser, page, errors = launch(playwright)
    page.goto(base)
    page.locator('[data-rhea-telegram-library]').dispatch_event('rhea:telegram-show')
    panel = page.locator('#enrich-activity')
    expect(panel.locator('#enrich-activity-status')).to_contain_text('2 publicações fora do registro desta cópia no [NEW] (publicação #777)')
    expect(panel.locator('#enrich-activity-local-text')).to_have_text('Letter T [NEW] · 55 de 413 verificadas')
    panel.get_by_role('button', name='Verificar e retomar').click()
    expect(panel.locator('#enrich-activity-feedback')).to_have_text('Histórico conferido. A fila foi retomada.')
    expect(panel).to_have_attribute('data-phase', 'running')
    expect(panel.get_by_role('button', name='Verificar e retomar')).to_be_hidden()
    assert len(telegram(operation='rebuildresume')) == 1 and not copies(), calls
    assert not errors, errors
    browser.close()


def scenario_context(playwright):
    # A held K read, then the operator switches to T: the late K answer must not touch the screen.
    fresh_state(hold={('forumpage', 30, None)})
    browser, page, errors = launch(playwright)
    open_requests(page)
    page.get_by_role('button', name='Organizar letra K').click()
    expect(page.locator('#enrich-rebuild-status')).to_have_text('Preparando a prévia…')
    advance_until(page, lambda: bool(held))
    page.get_by_role('button', name='Organizar letra T').click()
    expect(page.locator('#enrich-rebuild-targets')).to_contain_text('Letter T [NEW]')
    route, _ = held.pop()
    try:
        route.fulfill(json=page_of(30, None))
    except Exception:
        pass  # the aborted request may already be gone
    expect(page.locator('#enrich-rebuild-summary')).to_be_visible()
    expect(page.locator('#enrich-current-inventory')).to_be_empty()
    expect(page.locator('#enrich-rebuild-targets')).to_contain_text('Letter T')
    assert 'Letter K' not in page.locator('#enrich-rebuild').inner_text()

    # A wait on T, then a switch to K: the T resume is cancelled, K waits for the same shared deadline.
    fresh_state(waits={('forumpage', 9, None): 6})
    page.get_by_role('button', name='Organizar letra T').click()
    expect(countdown(page)).to_contain_text('00:06')
    page.get_by_role('button', name='Organizar letra K').click()
    expect(page.locator('#enrich-rebuild-wait-status')).to_contain_text('espera: Letter K e backup.')
    expect(countdown(page)).to_contain_text('00:06')
    page.clock.run_for(7_000)
    expect(page.locator('#enrich-rebuild-summary')).to_be_visible()
    expect(page.locator('#enrich-current-inventory')).to_be_empty()
    assert telegram(9) == [('forumpage', 9, None)], calls

    # No deadline given: no invented seconds, no loop, a contextual retry.
    fresh_state(waits={('forumpage', 9, None): 0})
    page.get_by_role('button', name='Organizar letra T').click()
    expect(page.locator('#enrich-current-inventory')).to_contain_text('sem informar o prazo')
    expect(page.locator('#enrich-rebuild-review')).to_have_text('Tentar leitura novamente')
    page.clock.run_for(60_000)
    assert telegram(9) == [('forumpage', 9, None)], calls
    page.locator('#enrich-rebuild-review').click()
    expect(page.locator('#enrich-rebuild-summary')).to_be_visible()
    expect(page.locator('#enrich-current-inventory')).to_be_empty()


    # Expired permission: an explanation and the same retry, never a loop.
    fresh_state(fail={('forumpage', 30, None): (401, 'access_required')})
    page.get_by_role('button', name='Organizar letra K').click()
    expect(page.locator('#enrich-current-inventory')).to_contain_text('Sua sessão expirou')
    expect(page.locator('#enrich-rebuild-review')).to_be_visible()
    page.clock.run_for(60_000)
    assert len(telegram(30)) == 1, calls

    # Leaving the tab during a wait cancels the resumption.
    fresh_state(waits={('forumpage', 9, None): 5})
    page.get_by_role('button', name='Organizar letra T').click()
    expect(countdown(page)).to_contain_text('00:05')
    page.evaluate("() => document.querySelector('[data-rhea-telegram-library]').dispatchEvent(new Event('rhea:telegram-hide'))")
    page.clock.run_for(10_000)
    assert telegram(9) == [('forumpage', 9, None)], calls
    assert copies() == [], calls
    assert not errors, errors
    browser.close()


def scenario_current_topic_series_count(playwright):
    original = TOPICS[30]
    names = [f'Kestrel {i:02d} Grove' for i in range(1, 53)]
    TOPICS[30] = [doc(3000 + i, f'[Fixture] {title} S01E01.mkv') for i, title in enumerate(names)]
    TOPICS[30].extend([doc(4001, '[Fixture] Kestrel 01 Grove S02E02.mkv'),
                       doc(4002, '[Other] Kestrel 02 Grove S01E01.mkv')])
    PAGES[30] = 30
    try:
        fresh_state()
        browser, page, errors = launch(playwright)
        open_requests(page)
        card = page.locator('#enrich-letter-options li').filter(
            has=page.get_by_role('button', name='Organizar letra K', exact=True))
        expect(card).to_contain_text('Requests · 2 séries · 37 arquivos')
        page.get_by_role('button', name='Contar séries em Letter K (Letra K)', exact=True).click()
        expect(card.get_by_role('status')).to_contain_text('52 séries identificadas em Letter K')
        assert telegram(30) == [('forumpage', 30, None), ('forumpage', 30, 'p30')]
        assert not telegram(operation='rebuilddestinations') and not copies() and not errors, (calls, errors)
        browser.close()
    finally:
        TOPICS[30] = original
        PAGES[30] = 100


def scenario_background_requests_recovers(playwright):
    failure = ('forumpage', 1, 'p20')
    fresh_state(hold={failure})
    browser, page, errors = launch(playwright)
    open_requests(page)
    expect(page.get_by_role('button', name=re.compile('Ler páginas? anterior'))).to_have_count(0)
    expect(page.locator('#enrich-letter-status')).to_be_empty()
    expect(page.locator('#enrich-retry-inventory')).to_be_hidden()
    expect(page.locator('#enrich-intake-progress-text')).to_contain_text('Leitura em andamento · Requests')
    expect(page.locator('#enrich-intake-progress progress')).not_to_have_attribute('value', re.compile('.+'))
    page.get_by_role('button', name='Organizar letra K').click()
    advance_until(page, lambda: bool(held))
    route, key = held.pop()
    assert key == failure
    route.fulfill(status=409, json={'state': 'forum_changed'})
    import_done(page)
    expect(page.locator('#enrich-review-requests-progress')).to_contain_text('Leitura concluída · Requests')
    expect(page.locator('#enrich-inventory-alert')).to_be_hidden()
    assert telegram(1) == [('forumpage', 1, None), failure, failure]
    assert not copies() and not errors, (calls, errors)
    browser.close()


def scenario_background_requests_restarts_expired_cursor(playwright):
    failure = ('forumpage', 1, 'p20')
    fresh_state(fail={failure: (400, 'forum_cursor_invalid')})
    browser, page, errors = launch(playwright)
    open_requests(page)
    expect(page.locator('#enrich-letter-options li').filter(
        has=page.get_by_role('button', name='Organizar letra K', exact=True))).to_contain_text('37 arquivos')
    expect(page.locator('#enrich-letter-status')).to_be_empty()
    assert telegram(1) == [('forumpage', 1, None), failure, ('forumpage', 1, None), failure]
    assert not copies() and not errors, (calls, errors)
    browser.close()


def scenario_intake_wait(playwright):
    failure = ('forumpage', 1, 'p20')
    fresh_state(waits={failure: 6})
    browser, page, errors = launch(playwright)
    open_requests(page)
    before = [('forumpage', 1, None), failure]
    advance_until(page, lambda: telegram(1) == before)
    expect(page.locator('#enrich-intake-progress-text')).to_contain_text('Leitura em pausa · Requests · 20 publicações lidas')
    expect(page.locator('#enrich-intake-timer')).to_be_visible()
    expect(page.locator('#enrich-letter-status')).to_be_empty()
    expect(page.locator('#enrich-retry-inventory')).to_be_hidden()
    page.clock.run_for(1_000)
    assert telegram(1) == before
    page.clock.run_for(6_000)
    expect(page.locator('#enrich-letter-options li').filter(
        has=page.get_by_role('button', name='Organizar letra K', exact=True))).to_contain_text('37 arquivos')
    expect(page.locator('#enrich-intake-progress-text')).to_have_text('Leitura concluída · Requests · 39 publicações lidas')
    expect(page.locator('#enrich-intake-timer')).to_be_hidden()
    assert telegram(1) == before + [failure]
    assert not copies() and not errors, (calls, errors)
    browser.close()


def scenario_intake_busy(playwright):
    busy = ('forumpage', 1, 'p20')
    fresh_state(fail={busy: (409, 'busy')})
    browser, page, errors = launch(playwright)
    open_requests(page)
    card = page.locator('#enrich-letter-options li').filter(has=page.get_by_role('button', name='Organizar letra K', exact=True))
    advance_until(page, lambda: '37 arquivos' in card.inner_text())
    expect(card).to_contain_text('37 arquivos')
    expect(page.locator('#enrich-letter-status')).to_be_empty()
    assert telegram(1) == [('forumpage', 1, None), busy, busy]
    assert not copies() and not errors, (calls, errors)
    browser.close()


def scenario_numeric_topics_before_requests_complete(playwright):
    original = TOPICS[1]
    try:
        for numeric_id in (9999, 900, None):
            numeric = [doc(numeric_id, '[Fixture] 5 Centimeters Per Second - 01.mkv')] if numeric_id else []
            TOPICS[1] = original + numeric
            fresh_state(requests_history_unavailable=True, numeric_destinations=[])
            browser, page, errors = launch(playwright)
            open_requests(page)
            page.get_by_role('button', name='Organizar Numbers 0-9', exact=True).click()
            expect(page.locator('#enrich-rebuild-targets')).to_contain_text('Numbers 0-9 [NEW]')
            advance_until(page, lambda: page.locator('#enrich-inventory-alert').is_visible())
            expect(page.locator('#enrich-rebuild-requests')).to_contain_text('Não foi possível preparar a prévia')
            backup = page.locator('#enrich-backup-status')
            if numeric_id == 9999:
                expect(page.locator('#enrich-review-backup-topic li')).to_have_text('Numbers 0-9')
            else:
                expect(backup).to_contain_text('Tópico Numbers 0-9 ausente.')
            assert state['numeric_destinations'] == (['replacement', 'backup'] if numeric_id == 9999 else ['replacement'])
            assert not telegram(operation='rebuildpreview') and not copies(), calls
            if numeric_id != 9999:
                state['requests_history_unavailable'] = False
                page.locator('#enrich-retry-requests').click()
                if numeric_id:
                    expect(page.locator('#enrich-review-backup-topic li')).to_have_text('Numbers 0-9')
                    assert state['numeric_destinations'] == ['replacement', 'backup']
                else:
                    expect(page.locator('#enrich-rebuild-status')).to_contain_text('Nenhum arquivo desta letra')
                    assert state['numeric_destinations'] == ['replacement']
            assert not copies() and not errors, (calls, errors)
            browser.close()
    finally:
        TOPICS[1] = original


def scenario_create_only(playwright):
    for blocked in (False, True):
        fresh_state(local_blocked=blocked, local_topics=[{'id': 14, 'title': 'Letter C'}, {'id': 15, 'title': 'Letra C'}],
                    backup_topics=[{'id': 82, 'title': 'Letter C', 'hasPublications': True}])
        TOPICS.update({14: [], 15: []})
        browser, page, errors = launch(playwright)
        try:
            open_requests(page)
            page.get_by_role('button', name='Organizar letra C').click()
            expect(page.locator('#enrich-review-backup-topic li')).to_have_text('Letter C')
            expect(page.locator('#enrich-backup-status')).to_have_text('Contém publicações')
            expect(page.locator('#enrich-rebuild-status')).to_contain_text('Nenhum arquivo desta letra')
            expect(page.locator('#enrich-rebuild-status')).to_contain_text(
                'precisa ter permissão' if blocked else 'Letter C [NEW]')
            assert len(telegram(operation='rebuilddestinations')) == 1, calls
            assert not telegram(operation='rebuildpreview') and not copies(), calls
            assert not errors, errors
        finally:
            browser.close()
            del TOPICS[14]
            del TOPICS[15]


def scenario_reorder_without_requests(playwright):
    fresh_state(execute=True, mal_binding=False, local_topics=[
        {'id': 34, 'title': 'Letter X'}, {'id': 35, 'title': 'Letter X [NEW]'}])
    TOPICS[34] = [doc(3101, '[Fixture] Xeno Archive - 02 [1080p].mkv'),
                  doc(3102, '[Fixture] Xeno Archive - 01 [1080p].mkv')]
    browser, page, errors = launch(playwright)
    try:
        open_requests(page)
        page.get_by_role('button', name='Organizar letra X', exact=True).click()
        authorize = page.get_by_role('button', name='Autorizar escrita')
        expect(authorize).to_be_enabled()
        expect(page.locator('#enrich-review-origins li')).to_have_text(['Letter X'])
        expect(page.locator('#enrich-review-target li')).to_have_text(['Letter X [NEW]'])
        expect(page.locator('#enrich-backup')).to_be_hidden()
        expect(page.locator('#enrich-stage-sheets')).to_contain_text('Preservadas')
        expect(page.locator('#enrich-plan-sources')).to_contain_text('Nenhum arquivo desta letra foi identificado em Requests')
        assert state['verified_order'] == [3102, 3101]
        assert not state['publications'] and not copies() and not lookups
        authorize.click()
        advance_until(page, lambda: page.locator('#enrich-write-telegram').is_visible())
        expect(page.locator('#enrich-write-telegram')).to_have_attribute('href', 'https://t.me/c/22222/35')
        assert [call[0] for call in copies()] == ['rebuildapprove']
        assert not ('forumtopics', 'backup', None) in calls and not errors, (calls, errors)
    finally:
        browser.close()
        del TOPICS[34]


def scenario_empty_current(playwright):
    fresh_state(empty_current=True, local_topics=[{'id': 32, 'title': 'Letra K'}])
    old = TOPICS[30]
    TOPICS[30] = []
    TOPICS[32] = []
    try:
        browser, page, errors = launch(playwright)
        open_requests(page)
        page.get_by_role('button', name='Organizar letra K').click()
        expect(page.locator('#enrich-choose-current-topic')).to_have_count(0)
        expect(page.locator('#enrich-review-origins li')).to_have_text(['Requests'])
        expect(page.locator('#enrich-review-target li')).to_have_text(['Letter K'])
        assert telegram(32) == [('forumpage', 32, None)]
        expect(page.locator('#enrich-rebuild-summary')).to_contain_text(
            'O tópico atual está vazio. A cópia usa apenas publicações de Requests.')
        expect(page.locator('#enrich-review-backup-topic li')).to_have_count(1)
        import_done(page)
        assert telegram(operation='rebuildpreview') and not telegram(operation='rebuilddestinations'), calls
        assert not errors, errors
        browser.close()
    finally:
        TOPICS[30] = old
        del TOPICS[32]


def scenario_automatic_current_topic(playwright):
    for conflict in (False, True):
        fresh_state(local_topics=[{'id': 32, 'title': 'Letter K'}])
        TOPICS[32] = [doc(4999, 'Kestrel Second Origin - 01.mkv')] if conflict else []
        browser, page, errors = launch(playwright)
        try:
            open_requests(page)
            expect(page.locator('#forum-topic')).to_have_count(0)
            assert telegram(1)[0] == ('forumpage', 1, None)
            page.get_by_role('button', name='Organizar letra K').click()
            if conflict:
                expect(page.locator('#enrich-current-inventory')).to_contain_text('Há publicações em mais de um tópico')
                expect(page.locator('#enrich-rebuild-status')).to_contain_text('aguarda a resolução dos tópicos')
                assert not telegram(operation='rebuildpreview'), calls
            else:
                expect(page.locator('#enrich-review-origins li')).to_have_text(['Letter K', 'Requests'])
                expect(page.locator('#enrich-review-target li')).to_have_text(['Letter K [NEW]'])
                import_done(page)
                assert all(post['id'] in state['verified_order'] for post in TOPICS[30])
            expect(page.locator('#enrich-choose-current-topic')).to_have_count(0)
            assert telegram(32) == [('forumpage', 32, None)]
            assert not copies() and not errors, (calls, errors)
        finally:
            browser.close()
            del TOPICS[32]


def scenario_backup_closed(playwright):
    fresh_state(backup_closed=True, backup_occupied=True)
    browser, page, errors = launch(playwright)
    open_requests(page)
    page.get_by_role('button', name='Organizar letra K').click()
    expect(page.locator('#enrich-backup-status')).to_contain_text('ainda contém publicações')
    expect(page.locator('#enrich-write-authorize')).to_be_disabled()
    assert copies() == [] and not telegram(operation='rebuildpreview'), calls
    state['backup_occupied'] = False
    page.get_by_role('button', name='Conferir destinos de novo').click()
    import_done(page)
    expect(page.locator('#enrich-review-backup-topic li')).to_have_count(1)
    assert not state['backup_closed'] and len(telegram(operation='rebuilddestinations')) == 2, calls
    assert copies() == [], calls
    no_overflow(page, 'backup')
    assert not errors, errors
    browser.close()


def scenario_markdown_and_metadata(playwright):
    # Requests arrives with names flattened by Telegram; the Markdown has the release names. Opening letter K
    # imports a MyAnimeList entry for all 29 works and includes the 37 release names in the authorized copy.
    mangled = ([doc(1000 + n, f'Fixture_Kanade_Sky_{n:02d}_1080p_{n:08X}.mkv') for n in range(1, 24)] +
               [doc(1100 + n, f'Fixture_Kotone_Field_S2_{n:02d}_1080p_{n + 100:08X}.mkv') for n in range(1, 15)] +
               [doc(1200 + n, f'[Fixture] Tsuki ga Kirei - {n:02d} [720p].mkv') for n in range(1, 3)])
    markdown = ('# Animes\n## Kanade Sky\n' + ''.join(f'[Fixture] Kanade Sky - {n:02d} [1080p] [{n:08X}]\n' for n in range(1, 24)) +
                '## Kotone Field\n### 2nd Season\n' + ''.join(f'[Fixture] Kotone Field S2 - {n:02d} [1080p] [{n + 100:08X}]\n' for n in range(1, 15)))
    original, original_k = TOPICS[1], TOPICS[30]
    TOPICS[1] = mangled
    # The letter's first work has a cover written by the operator; it receives the MyAnimeList sheet below it.
    TOPICS[30] = [{'id': 2000, 'kind': 'cover', 'heading': 'Kestrel Acorn', 'caption': 'Kestrel Acorn [1.2GB]'}] + original_k
    try:
        fresh_state(execute=True, reference=markdown, mal_binding=True, lookup_echo=True, mal_probe_offline=True)
        browser, page, errors = launch(playwright)
        page.goto(base)
        # Opening the tab loads the Markdown from Drive and the topic list on its own.
        page.locator('[data-rhea-telegram-library]').dispatch_event('rhea:telegram-show')
        expect(page.locator('#forum-reference-status')).to_contain_text('Referência de nomes em uso: 37 nomes')
        expect(page.locator('#forum-organize')).to_be_visible()
        page.locator('#forum-organize').click()
        expect(page.locator('#enrich-letter-options')).to_contain_text('Letra K')
        now = page.evaluate('Date.now()')
        page.clock.pause_at((now + 1_000) / 1000)
        page.get_by_role('button', name='Organizar letra K').click()
        approve = page.get_by_role('button', name='Autorizar escrita')
        metadata = page.locator('#enrich-rebuild-metadata')
        import_done(page)
        # Complete entries with a known fansub: InfoAnime is not asked at all.
        expect(metadata).to_contain_text('MyAnimeList: 29/29 obras com ficha.')
        expect(page.locator('#enrich-metadata-progress')).to_be_empty()
        assert infoanime.count('search') == 0, infoanime
        assert len([item for item in lookups if item.get('provider') == 'mal']) == 29, lookups
        assert len([item for item in lookups if 'malId' in item]) == 29, lookups
        expect(page.locator('#enrich-plan-counts li')).to_have_text(['29 blocos de obras', '244 publicações'])
        page.locator('#enrich-rebuild-works > summary').click()
        works = page.locator('#enrich-rebuild-work-list')
        expect(works).to_contain_text('Kanade Sky')
        expect(works).to_contain_text('23 nomes do Markdown')
        expect(works).to_contain_text('Kotone Field · Temporada 2')
        snap(page, 'mobile-9-letter-metadata')
        snap_element(page, '#enrich-rebuild', 'mobile-9-letter-metadata-section')
        assert copies() == [] and 'captioned' not in state, 'nothing is written before the authorization'
        import_done(page)
        expect(page.locator('#enrich-plan-enrichment li')).to_have_text(
            ['29 fichas', '28 capas novas do MyAnimeList', '37 legendas com nomes do Markdown'])
        approve.click()
        publish = page.locator('#enrich-publish-status')
        for _ in range(60):
            page.clock.run_for(500)
            if 'Cópia em andamento no servidor' in publish.inner_text():
                break
            page.wait_for_timeout(100)
        expect(publish).to_contain_text('Cópia em andamento no servidor')
        names = [post['text'] for post in state['publications'] if post['kind'] == 'name']
        assert len(names) == 37, len(names)
        covers = [post for post in state['publications'] if post['kind'] == 'sheet']
        assert [post['id'] for post in covers] == [2000], covers
        assert covers[0]['text'].startswith('Kestrel Acorn [7,63 MiB]\n\nFicha técnica · Kestrel Acorn\nSérie de TV · 2020 · 26 episódios'), covers[0]['text']
        assert covers[0]['bold'] == len('Kestrel Acorn')
        assert 'Fansub: Fixture' in covers[0]['text'] and 'https://myanimelist.net/anime/' in covers[0]['text']
        inserts = [post for post in state['publications'] if post['kind'] == 'insert']
        assert len(inserts) == 28 and all(post['url'].startswith('https://cdn.myanimelist.net/') for post in inserts)
        first = state['destination_order'].index(inserts[0]['id'])
        assert state['destination_order'][first - 1] == 2_147_483_647
        assert names[0] == '[Fixture] Kanade Sky - 01 [1080p] [00000001]', names[0]
        assert '[Fixture] Kotone Field S2 - 01 [1080p] [00000065]' in names
        order = [call[0] for call in calls if call[0] in ('catalogcaptions', 'rebuildpreview', 'rebuildapprove')]
        assert order == ['rebuildpreview', 'rebuildapprove'], order
        assert not errors, errors
        browser.close()
    finally:
        TOPICS[1], TOPICS[30] = original, original_k


def scenario_never_plain_paste(playwright):
    # The write never opens as a plain paste of the operator's work: without MyAnimeList entries nothing is copied.
    for label, changes, message in (
            ('mal unconfigured', {'mal_binding': False, 'lookup_echo': False}, 'Cadastre seu Client ID'),
            ('mal without entries', {'lookup_echo': False}, 'Nenhuma obra desta letra recebeu ficha do MyAnimeList')):
        fresh_state(**changes)
        browser, page, errors = launch(playwright)
        open_requests(page)
        page.get_by_role('button', name='Organizar letra K').click()
        for _ in range(120):
            page.clock.run_for(500)
            page.wait_for_timeout(10)
            if page.locator('#enrich-write-hint').is_visible() and message in page.locator('#enrich-write-hint').inner_text():
                break
        expect(page.locator('#enrich-write-hint')).to_contain_text(message)
        expect(page.locator('#enrich-write-hint')).to_contain_text('Refazer escrita')
        expect(page.locator('#enrich-write-authorize')).to_be_disabled()
        expect(page.locator('#enrich-write-redo')).to_be_enabled()
        snap_element(page, '#enrich-rebuild', 'mobile-12-' + label.replace(' ', '-'))
        assert copies() == [] and 'captioned' not in state, (label, calls)
        assert not telegram(operation='rebuildapprove'), label
        # Recover the same letter after the credential/results become available.
        state.update(mal_binding=True, lookup_echo=True)
        lookups_before = len(lookups)
        page.get_by_role('button', name='Refazer escrita').click()
        import_done(page)
        assert len(lookups) > lookups_before and not telegram(operation='rebuildapprove'), label
        assert not errors, errors
        browser.close()


def scenario_reference_missing(playwright):
    # Without the Markdown the letter is not copied: the names would stay as Telegram shows them.
    fresh_state()
    state.pop('reference')
    browser, page, errors = launch(playwright)
    page.goto(base)
    page.locator('#forum-reference').click()
    expect(page.locator('#forum-reference-status')).to_contain_text('Nenhum Markdown de referência')
    page.locator('#forum-load').click()
    page.locator('#forum-organize').click()
    page.get_by_role('button', name='Organizar letra K').click()
    expect(page.locator('#enrich-rebuild-status')).to_contain_text('só é copiada com os nomes do Markdown')
    expect(page.locator('#enrich-rebuild-status')).to_contain_text('Nenhum Markdown de referência')
    expect(page.locator('#enrich-write-authorize')).to_be_disabled()
    assert copies() == [] and not telegram(operation='rebuildpreview'), calls
    assert not errors, errors
    browser.close()


def scenario_occupied_topics(playwright):
    # The write always starts from empty topics: both occupied topics are named, then emptied and checked again.
    fresh_state(occupied=['destination', 'local'])
    browser, page, errors = launch(playwright)
    open_requests(page)
    page.get_by_role('button', name='Organizar letra K').click()
    alert = page.locator('#enrich-write-alert')
    advance_until(page, alert.is_visible)
    expect(alert).to_contain_text('Os tópicos Letter K [NEW] e Letter K do grupo de backup já têm arquivos.')
    expect(alert).to_contain_text('Use Diagnosticar e procurar operação para consultar novamente')
    expect(page.locator('#enrich-write-authorize')).to_be_disabled()
    snap_element(page, '#enrich-rebuild', 'mobile-10-occupied')
    state['occupied'] = ['local']
    state['archived_copy'] = True
    state['live_activity'] = {'phase': 'archived', 'letter': 'K', 'total': 243, 'local': 80, 'backup': 0,
                              'job': 'a' * 64, 'canResume': True}
    page.get_by_role('button', name='Diagnosticar e procurar operação').click()
    expect(alert).to_contain_text('O tópico Letter K [NEW] já tem arquivos.')
    expect(alert).to_contain_text('A fila está livre.')
    panel = page.locator('#enrich-activity')
    advance_until(page, lambda: panel.get_attribute('data-phase') == 'archived')
    expect(panel.get_by_role('button', name='Cancelar reconstrução')).to_be_hidden()
    expect(panel.get_by_role('button', name='Verificar e retomar')).to_be_enabled()
    # Even while this snapshot is visible, the panel must allow a fresh review.
    state.pop('occupied')
    page.get_by_role('button', name='Diagnosticar e procurar operação').click()
    import_done(page)
    expect(page.get_by_role('button', name='Autorizar escrita')).to_be_enabled()
    expect(page.get_by_role('button', name='Refazer escrita')).to_be_enabled()
    expect(alert).to_be_hidden()
    snap_element(page, '#enrich-rebuild', 'mobile-11-ready')
    assert copies() == [], calls
    assert not errors, errors
    browser.close()


def scenario_preflight_unavailable(playwright):
    fresh_state(preview_login=True)
    browser, page, errors = launch(playwright)
    open_requests(page)
    page.get_by_role('button', name='Organizar letra K').click()
    hint = page.locator('#enrich-write-hint')
    redo = page.get_by_role('button', name='Refazer escrita')
    advance_until(page, lambda: hint.is_visible() and 'Sua sessão precisa ser renovada' in hint.inner_text())
    expect(hint).to_contain_text('Sua sessão precisa ser renovada')
    expect(redo).to_be_enabled()
    page.clock.run_for(5_000)
    assert len(telegram(operation='rebuildpreview')) == 1
    state.update(preview_login=False, preview_unavailable=True)
    redo.click()
    for _ in range(5):
        page.wait_for_timeout(100)
        page.clock.run_for(1_100)
    expect(hint).to_contain_text('O leitor do Telegram não respondeu')
    expect(redo).to_be_enabled()
    assert len(telegram(operation='rebuildpreview')) == 2
    state.update(preview_unavailable=False, preview_missing_backup=True)
    redo.click()
    advance_until(page, lambda: 'o tópico não foi encontrado' in hint.inner_text())
    expect(hint).to_contain_text('no grupo de backup')
    expect(redo).to_be_enabled()
    page.clock.run_for(5_000)
    assert len(telegram(operation='rebuildpreview')) == 3
    state['preview_missing_backup'] = False
    redo.click()
    import_done(page)
    assert copies() == [] and 'captioned' not in state, calls
    assert not errors, errors
    browser.close()


def scenario_close_during_preflight(playwright):
    fresh_state(detached_check=True)
    browser, page, errors = launch(playwright)
    open_requests(page)
    page.get_by_role('button', name='Organizar letra K').click()
    panel = page.locator('#enrich-check-status')
    advance_until(page, lambda: panel.is_visible() and 'Você pode fechar esta aba.' in panel.inner_text())
    expect(panel).to_contain_text('Em andamento no leitor.')
    assert len(telegram(operation='rebuildpreview')) == 1 and not copies()
    page.close()
    browser.close()
    state['saved_check']['phase'] = 'ready'
    # Open the library in a clean context. The outcome comes from the simulated reader, not browser storage.
    browser, reopened, reopened_errors = launch(playwright)
    open_requests(reopened)
    expect(reopened.locator('#enrich-check-status')).to_contain_text('Letra K · Conferência concluída.')
    assert len(telegram(operation='rebuildpreview')) == 1 and not copies()
    reopened.get_by_role('button', name='Organizar letra K').click()
    import_done(reopened)
    assert not copies() and not (errors or reopened_errors), (calls, errors, reopened_errors)
    browser.close()


def scenario_expired_preflight(playwright):
    # The reference already matches; a slow import can outlive the first preview without needing a caption edit.
    fresh_state(execute=True)
    browser, page, errors = launch(playwright)
    now = open_requests(page)
    state['preview_expires_at'] = now + 5 * 60_000
    page.get_by_role('button', name='Organizar letra K').click()
    import_done(page)
    page.clock.run_for(5 * 60_000 + 1)
    state['preview_expired'] = True
    page.get_by_role('button', name='Autorizar escrita').click()
    expect(page.locator('#enrich-publish-status')).to_contain_text('Conferência concluída')
    page.clock.run_for(1_100)
    expect(page.locator('#enrich-publish-status')).to_contain_text('Cópia em andamento no servidor')
    steps = [call[0] for call in calls if call[0] in ('rebuildpreview', 'catalogcaptions', 'rebuildapprove')]
    assert steps == ['rebuildpreview', 'rebuildpreview', 'rebuildapprove'], steps
    assert not errors, errors
    browser.close()


def scenario_unordered(playwright):
    original = TOPICS[1]
    TOPICS[1] = [
        doc(1001, 'Kanade Sky - 03.mkv'),
        {'id': 1100, 'kind': 'note', 'caption': 'Series: Kanade Sky'},
        {**doc(1103, '02.mkv'), 'replyToId': 1100},
        doc(1104, '01.mkv'),
        {'id': 1102, 'kind': 'cover', 'caption': 'Series: Kanade Sky'},
    ]
    fresh_state()
    browser, page, errors = launch(playwright)
    try:
        open_requests(page)
        expect(page.get_by_role('checkbox', name='Origem com publicações misturadas')).to_have_count(0)
        expect(page.locator('#enrich-source')).not_to_contain_text('#1104')
        page.get_by_role('button', name='Organizar letra K').click()
        import_done(page)
        assert state['verified_order'][:4] == [1102, 1100, 1103, 1001]
        assert 1104 not in state['verified_order']
        assert not any(call[0] == 'rebuildapprove' for call in calls)
        assert not errors, errors
    finally:
        browser.close()
        TOPICS[1] = original


def scenario_review_names(playwright):
    original = TOPICS[30]
    TOPICS[30] = original + [doc(2207, 'E01.mkv'), doc(2208, 'E02.mkv')]
    fresh_state()
    browser, page, errors = launch(playwright, viewport={'width': 390, 'height': 844}, mobile=True)
    try:
        open_requests(page)
        page.get_by_role('button', name='Organizar letra K').click()
        expect(page.locator('#enrich-plan-review')).to_be_visible()
        names = page.locator('#enrich-plan-notes section').filter(has_text='Arquivos sem título reconhecível')
        expect(names).to_be_hidden()
        page.get_by_text('Itens para conferir', exact=True).click()
        expect(names.get_by_role('listitem')).to_have_text(['#2207 E01.mkv', '#2208 E02.mkv'])
        expect(page.locator('#enrich-review-origins li')).to_have_text(['Letter K', 'Requests'])
        expect(page.locator('#enrich-review-target li')).to_have_text(['Letter K [NEW]'])
        assert names.get_by_role('listitem').first.evaluate("el => getComputedStyle(el, '::marker').content").startswith('"●')
        no_overflow(page, 'review')
        assert not errors, errors
    finally:
        browser.close()
        TOPICS[30] = original


def scenario_reverse_audit(playwright):
    fresh_state(execute=True, reverse_audit={'expected': 3, 'actual': 2, 'matched': 2, 'missing': [1201],
                                            'sheets': [1201], 'covers': [1201], 'order': [4000],
                                            'changed': [], 'unexpected': [], 'sources': [], 'preserve': []})
    original = TOPICS[30]
    TOPICS[30] = [doc(2201, '[Fixture] Kestrel Archive - 01 [1080p].mkv'),
                  doc(2202, '[Fixture] Kestrel Archive - 03 [1080p].mkv')]
    browser, page, errors = launch(playwright)
    try:
        open_requests(page)
        page.get_by_role('button', name='Conferir Letter K [NEW]', exact=True).click()
        panel = page.locator('#enrich-reverse')
        advance_until(page, lambda: panel.get_by_role('button', name='Preparar reparo em ordem').is_visible())
        assert any(item.get('provider') == 'mal' for item in lookups)
        assert not copies() and not telegram(operation='rebuilddestinations')
        panel.get_by_text('Ver publicações e obras a conferir').click()
        for label in ['Arquivos ou publicações que faltam', 'Fichas técnicas que faltam', 'Capas que faltam', 'Publicações fora de ordem']:
            expect(panel.get_by_role('heading', name=label)).to_be_visible()
        expect(panel.get_by_role('heading', name='Episódios a conferir nas origens')).to_be_visible()
        expect(panel.get_by_text('Kestrel Archive · Temporada 1 · Episódios faltantes: 02.')).to_be_visible()
        panel.get_by_role('button', name='Preparar reparo em ordem').click()
        approve = page.get_by_role('button', name='Autorizar escrita')
        expect(approve).to_be_enabled()
        approve.click()
        advance_until(page, lambda: bool(copies()))
        total = len(state['destination_order'])
        state['live_activity'] = {'phase': 'done', 'letter': 'K', 'local': total, 'total': total,
                                  'repairOfTopicId': 31, 'destination': {'channelId': '22222', 'topicId': 44}}
        promote = page.get_by_role('button', name='Publicar versão reparada')
        page.evaluate("window.dispatchEvent(new Event('online'))")
        expect(promote).to_be_visible()
        promote.click()
        expect(page.locator('#enrich-activity-feedback')).to_contain_text('Versão reparada publicada')
        expect(promote).to_be_hidden()
        assert not errors, errors
    finally:
        browser.close()
        TOPICS[30] = original

def scenario_series_library(playwright):
    filename = '[Fixture] Tapestry - 01 [BD].mkv'
    markdown = '## Tapestry\n- `' + filename + '`\n## Kumo\n- `[Fixture] Kumo - 01.mkv`\n'
    plan = {'letter': 'T', 'sourceTopicId': 1, 'currentTopicId': 9, 'replacementTopicId': 41,
            'backupTopicId': 81, 'ids': [], 'order': [3001], 'beforeId': None}
    fresh_state(reference=markdown, catalog_plan=plan,
                live_activity={'phase': 'done', 'letter': 'T', 'total': 1, 'local': 1, 'backup': 1})
    TOPICS[41] = [doc(4100, filename), doc(4101, '[Fixture] Kumo - 01.mkv')]
    browser, page, errors = launch(playwright)
    try:
        open_requests(page)
        page.get_by_role('button', name='Organizar letra T').click()
        advance_until(page, lambda: 'Leitura de Letter T concluída' in page.locator('#enrich-current-progress').inner_text())
        expect(page.locator('#enrich-current-progress')).to_contain_text('Leitura de Letter T concluída')
        page.get_by_role('button', name='Biblioteca de séries').click()
        dialog = page.get_by_role('dialog', name='Biblioteca de séries')
        expect(dialog.get_by_text('Tapestry · 1/1 com link')).to_be_visible()
        expect(dialog.get_by_text('Kumo · 0/1 com link')).to_be_visible()
        dialog.get_by_role('button', name='Conferir última escrita').click()
        expect(dialog.get_by_role('status').last).to_contain_text('1 arquivo vinculado')
        dialog.get_by_label('Disponibilidade').select_option('written')
        expect(dialog.get_by_text('Kumo · 0/1 com link')).to_have_count(0)
        dialog.get_by_text('Tapestry · 1/1 com link').click()
        expect(dialog.get_by_role('link', name='Escrita conferida · Abrir no Telegram')).to_have_attribute('href', 'https://t.me/c/22222/41/4100')
        with page.expect_download() as download:
            dialog.get_by_role('button', name='Baixar Markdown atualizado').click()
        exported = Path(download.value.path()).read_text()
        assert 'Leitura confirmada · Telegram](https://t.me/c/22222/9/3001)' in exported
        assert 'Escrita e leitura confirmadas · Telegram](https://t.me/c/22222/41/4100)' in exported
        assert '/4101' not in exported
        assert exported.endswith('## Kumo\n- `[Fixture] Kumo - 01.mkv`\n')
        assert not errors, errors
    finally:
        browser.close()
        TOPICS[41] = []


def scenario_series_evidence_states(playwright):
    # Requests holds a pending copy, the receipt names a copy that [NEW] does not show, and a third file was never
    # found: the screen and the exported Markdown keep these apart from confirmed reads and writes.
    markdown = ('## Kanade Sky\n- `[Fixture] Kanade Sky - 01 [1080p].mkv`\n## Tapestry\n'
                '- `[Fixture] Tapestry - 01 [BD].mkv`\n- `[Fixture] Tapestry - 02 [BD].mkv`\n- `[Fixture] Tapestry - 03 [BD].mkv`\n')
    plan = {'letter': 'T', 'sourceTopicId': 1, 'currentTopicId': 9, 'replacementTopicId': 41,
            'backupTopicId': 81, 'ids': [], 'order': [3001, 3002], 'beforeId': None}
    receipt = {'total': 2, 'localCopies': [{'sourceId': 3001, 'destinationId': 4100}, {'sourceId': 3002, 'destinationId': 4102}],
               'copies': [{'sourceId': 3001, 'destinationId': 8100}, {'sourceId': 3002, 'destinationId': 8102}]}
    fresh_state(reference=markdown, catalog_plan=plan, receipt=receipt,
                live_activity={'phase': 'done', 'letter': 'T', 'total': 2, 'local': 2, 'backup': 2})
    TOPICS[41] = [doc(4100, '[Fixture] Tapestry - 01 [BD].mkv')]
    browser, page, errors = launch(playwright)
    try:
        open_requests(page)
        page.get_by_role('button', name='Organizar letra T').click()
        advance_until(page, lambda: 'Leitura de Letter T concluída' in page.locator('#enrich-current-progress').inner_text())
        page.get_by_role('button', name='Biblioteca de séries').click()
        dialog = page.get_by_role('dialog', name='Biblioteca de séries')
        expect(dialog.locator('#series-library-summary')).to_have_text(
            'No catálogo: 2 localizados · 1 cópia pendente · 1 inconclusivo.')
        dialog.get_by_text('Kanade Sky · 1/1 com link').click()
        expect(dialog.get_by_role('link', name='Cópia pendente em Requests · Abrir no Telegram')).to_have_attribute(
            'href', 'https://t.me/c/22222/1001')
        dialog.get_by_role('button', name='Conferir última escrita').click()
        expect(dialog.locator('#series-library-feedback')).to_have_text(
            '1 arquivo vinculado ao Markdown. 1 publicação do recibo não foi localizada no [NEW]; '
            '1 arquivo do catálogo ficou inconclusivo.')
        expect(dialog.locator('#series-library-summary')).to_have_text(
            'No catálogo: 1 escrita confirmada · 1 cópia pendente · 2 inconclusivos.')
        dialog.get_by_label('Disponibilidade').select_option('review')
        expect(dialog.get_by_text('Kanade Sky · 1/1 com link')).to_have_count(0)
        dialog.get_by_text('Tapestry · 1/2 com link').click()
        rows = dialog.locator('details[data-series="Tapestry"] li')
        expect(rows.filter(has_text='Tapestry - 02')).to_contain_text('o recibo registra a cópia, mas ela não foi localizada no [NEW]')
        expect(rows.filter(has_text='Tapestry - 03')).to_contain_text('Conferência inconclusiva: leitura parcial ou fonte indisponível')
        dialog.get_by_label('Disponibilidade').select_option('pending')
        expect(dialog.get_by_text('Kanade Sky · 1/1 com link')).to_be_visible()
        expect(dialog.get_by_text(re.compile('^Tapestry'))).to_have_count(0)
        with page.expect_download() as download:
            dialog.get_by_role('button', name='Baixar Markdown atualizado').click()
        lines = Path(download.value.path()).read_text().split('\n')
        assert lines[1].endswith('[Cópia pendente · Telegram](https://t.me/c/22222/1001) <!-- /rhea:telegram -->'), lines[1]
        assert '[Escrita e leitura confirmadas · Telegram](https://t.me/c/22222/41/4100)' in lines[3], lines[3]
        # Tapestry 02 was read in Letter T, but its write could not be confirmed: the read stays, nothing claims the write.
        assert '[Leitura confirmada · Telegram](https://t.me/c/22222/9/3002)' in lines[4], lines[4]
        assert 'Escrita' not in lines[4], lines[4]
        assert lines[5].endswith('<!-- rhea:telegram --> Conferência inconclusiva <!-- /rhea:telegram -->'), lines[5]
        assert not errors, errors
    finally:
        browser.close()
        TOPICS[41] = []


def scenario_baseline(playwright):
    # The old interface: the letter notice keeps the first number until the operator taps the preview button.
    fresh_state(waits={('forumpage', 30, None): 12})
    browser, page, errors = launch(playwright)
    open_requests(page)
    page.get_by_role('button', name=re.compile('Revisar letra K|Organizar letra K')).click()
    expect(page.locator('#enrich-current-inventory')).to_contain_text('12 s')
    snap(page, 'before-1-wait-12')
    snap_element(page, '#enrich-rebuild', 'before-rebuild-wait-section')
    page.clock.run_for(5_000)
    snap(page, 'before-2-after-5s')
    frozen = page.locator('#enrich-current-inventory').inner_text()
    page.clock.run_for(8_000)
    report['baseline'] = {'after_5s': frozen, 'after_13s': page.locator('#enrich-current-inventory').inner_text(),
                          'letter_reads': len(telegram(30))}
    browser.close()


if __name__ == '__main__':
    with sync_playwright() as playwright:
        if baseline:
            scenario_baseline(playwright)
        else:
            scenario_letter_k(playwright, {'width': 390, 'height': 844}, True, 'mobile')
            scenario_letter_k(playwright, {'width': 1280, 'height': 900}, False, 'desktop')
            scenario_execute(playwright)
            scenario_recover_existing(playwright)
            scenario_follow_and_cancel_check(playwright)
            scenario_visible_queue(playwright)
            scenario_reconnect_queue(playwright)
            scenario_suspend_and_inspect(playwright)
            scenario_resume_queue(playwright)
            scenario_cancel_queue(playwright, {'width': 390, 'height': 844}, True, 'mobile')
            scenario_cancel_queue(playwright, {'width': 1280, 'height': 900}, False, 'desktop')
            scenario_unordered(playwright)
            scenario_review_names(playwright)
            scenario_reverse_audit(playwright)
            scenario_context(playwright)
            scenario_current_topic_series_count(playwright)
            scenario_background_requests_recovers(playwright)
            scenario_background_requests_restarts_expired_cursor(playwright)
            scenario_intake_wait(playwright)
            scenario_intake_busy(playwright)
            scenario_numeric_topics_before_requests_complete(playwright)
            scenario_create_only(playwright)
            scenario_reorder_without_requests(playwright)
            scenario_empty_current(playwright)
            scenario_automatic_current_topic(playwright)
            scenario_backup_closed(playwright)
            scenario_markdown_and_metadata(playwright)
            scenario_reference_missing(playwright)
            scenario_never_plain_paste(playwright)
            scenario_series_evidence_states(playwright)
            scenario_occupied_topics(playwright)
            scenario_preflight_unavailable(playwright)
            scenario_close_during_preflight(playwright)
            scenario_expired_preflight(playwright)
            scenario_series_library(playwright)
    print(json.dumps(report))
    print('Letter rebuild smoke test passed.' if not baseline else 'Baseline captured.')
