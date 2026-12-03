from contextlib import closing
from io import BytesIO
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from shaft_migrate import apply_plan, build_plan, work_id


class ShaftMigrationTests(unittest.TestCase):
    def setUp(self):
        self.pictures = Path(self.enterContext(TemporaryDirectory())) / 'Pictures'
        self.source = self.pictures / 'ShaftImages'
        self.destination = self.pictures / 'Shaft' / 'Illusts'
        self.source.mkdir(parents=True)
        self.db = self.enterContext(closing(sqlite3.connect(':memory:')))
        self.enterContext(patch('shaft_migrate.sleep'))

    def add_file(self, filename, folder=None, data=b'test image'):
        path = (folder or self.source) / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def test_reads_legacy_and_multipage_names(self):
        for filename in ('木漏れ日 12345678 p0.jpg', '木漏れ日 12345678 p1.png', '12345678_p2.JPG',
                         '__12345678.png', '12345678.webp'):
            with self.subTest(filename=filename):
                self.assertEqual(work_id(filename), '12345678')
        for filename in ('unknown.jpg', 'art12345678.png', 'art 12345678.txt'):
            self.assertIsNone(work_id(filename))

    def test_ignores_camera_names_without_discarding_numeric_shaft_names(self):
        for filename in ('IMG_20240131.jpg', 'PXL_20240131_132005123.jpg', 'Screenshot_20240131-132005.png'):
            self.assertIsNone(work_id(filename))
        self.assertEqual(work_id('20240131.jpg'), '20240131')
        self.assertEqual(work_id('IMG 12345678 p1.jpg'), '12345678')

    def test_offline_migrates_missing_page_without_overwriting(self):
        folder = self.destination / '作者 (42)'
        existing = self.add_file('星 12345678 p0.jpg', folder, b'existing page')
        duplicate = self.add_file('星 12345678 p0.jpg', data=b'different page')
        missing = self.add_file('星 12345678 p1.png')
        unknown = self.add_file('Sem ID.png')

        plan = build_plan(self.pictures, self.db, offline=True)
        states = {row['arquivo']: row['estado'] for row in plan['arquivos']}
        self.assertEqual(states, {existing.name: 'destino_ocupado', missing.name: 'pronto',
                                  unknown.name: 'sem_id'})
        self.assertTrue(missing.exists())

        self.assertEqual(apply_plan(self.pictures, plan), {'movidos': 1})
        self.assertEqual(existing.read_bytes(), b'existing page')
        self.assertEqual(duplicate.read_bytes(), b'different page')
        self.assertEqual((folder / missing.name).read_bytes(), b'test image')
        self.assertFalse(missing.exists())
        self.assertTrue(unknown.exists())
        self.assertEqual(apply_plan(self.pictures, plan), {'origem_ausente': 1})

    def test_uses_verified_related_works_and_keeps_cached_metadata(self):
        for work in ('10000001', '10000002', '10000003'):
            self.add_file(f'Obra {work}.jpg')

        def artwork(work, artist='42'):
            return {'id': work, 'userId': artist, 'userName': '作者/Studio'}

        first = artwork('10000001')
        first['userIllusts'] = {
            '10000002': artwork('10000002'),
            '10000003': artwork('10000003', artist='99'),
            '10000004': artwork('10000004'),
        }
        requests = []

        def open_request(request, timeout):
            work = request.full_url.rsplit('/', 1)[-1]
            requests.append(work)
            if work == '10000001':
                return BytesIO(json.dumps({'error': False, 'body': first}).encode())
            raise HTTPError(request.full_url, 404, 'Not found', {}, BytesIO())

        plan = build_plan(self.pictures, self.db, open_request=open_request)
        self.assertEqual(requests, ['10000001', '10000003'])
        self.assertEqual([row['estado'] for row in plan['arquivos']],
                         ['pronto', 'pronto', 'obra_indisponivel'])
        self.assertEqual(plan['arquivos'][0]['pasta'], '作者_Studio (42)')
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM authors').fetchone()[0], 2)
        cached_plan = build_plan(self.pictures, self.db, offline=True)
        self.assertEqual([row['estado'] for row in cached_plan['arquivos']],
                         ['pronto', 'pronto', 'consulta_pendente'])

    def test_rate_limit_persists_across_previews(self):
        self.add_file('Obra 10000001.jpg')

        def rate_limited(request, timeout):
            raise HTTPError(request.full_url, 429, 'Rate limited', {'Retry-After': '120'}, BytesIO())

        plan = build_plan(self.pictures, self.db, open_request=rate_limited)
        self.assertIn('429', plan['pausa'])
        self.assertEqual(plan['arquivos'][0]['estado'], 'consulta_pendente')
        with patch('shaft_migrate.fetch_authors') as fetch:
            plan = build_plan(self.pictures, self.db)
            fetch.assert_not_called()
        self.assertIn('Aguarde', plan['pausa'])

    def test_skips_if_author_folder_changes_after_preview(self):
        folder = self.destination / 'Artista (42)'
        self.add_file('Obra 10000001 p0.jpg', folder)
        source = self.add_file('Obra 10000001 p1.jpg')
        plan = build_plan(self.pictures, self.db, offline=True)
        renamed = folder.rename(self.destination / 'Novo nome (42)')
        self.assertEqual(apply_plan(self.pictures, plan), {'pasta_alterada': 1})
        self.assertTrue(source.exists())
        self.assertFalse((renamed / source.name).exists())

    def test_copy_failure_preserves_original_and_cleans_output(self):
        folder = self.destination / 'Artista (42)'
        self.add_file('Obra 10000001 p0.jpg', folder)
        source = self.add_file('Obra 10000001 p1.jpg')
        plan = build_plan(self.pictures, self.db, offline=True)
        with patch('shaft_migrate.os.fsync', side_effect=OSError('Falha de gravação')):
            self.assertEqual(apply_plan(self.pictures, plan), {'falhas': 1})
        self.assertTrue(source.exists())
        self.assertFalse((folder / source.name).exists())


if __name__ == '__main__':
    unittest.main()
