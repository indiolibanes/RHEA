import json
import re
import os
import functools
from tempfile import TemporaryDirectory
from pathlib import Path
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
from playwright.sync_api import sync_playwright, expect

class QuietServer(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

web = Path(__file__).resolve().parents[1]
# The mirrored hosts serve the same interface under their own API prefix and header names (src/rhea/host.mjs).
host_source = (web / 'src' / 'rhea' / 'host.mjs').read_text()
API = re.search(r"api: '([^']+)'", host_source).group(1)
HEADER = re.search(r"header: '([^']+)'", host_source).group(1).lower()
NAME = re.search(r"name: '([^']+)'", host_source).group(1)
TITLE = re.search(r"title: '([^']*)'", host_source).group(1)
STORAGE = re.search(r"storage: '([^']+)'", host_source).group(1)

server = ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(QuietServer, directory=str(Path(__file__).resolve().parents[1] / 'dist')))
threading.Thread(target=server.serve_forever, daemon=True).start()
base = f'http://127.0.0.1:{server.server_port}'
account = 'mock-google-account'
connected = True
listing_error = False
workspace_ready = True
status_pending = False
mcp_available = False
mcp_legacy = False
mcp_granted = True
requests = []
mtproto_calls = []
mirror_steps = 0
anime_available = False
organization_steps = []
reservations = {}
files = []
seen = set()
cloud_connected = False
cloud_items = {
    'root': [{'id': 'cloud-pixiv', 'name': 'PIXIV', 'mimeType': 'application/vnd.google-apps.folder'}],
    'cloud-pixiv': [
        {'id': 'cloud-artist', 'name': 'Artist', 'mimeType': 'application/vnd.google-apps.folder'},
        {'id': 'cloud-image', 'name': 'Synthetic image.jpg', 'mimeType': 'image/jpeg', 'version': '10'},
    ],
    'cloud-artist': [],
}
root = {'id': 'rhea-root', 'name': 'RHEA', 'mimeType': 'application/vnd.google-apps.folder', 'size': None}

mega_key = 'AAECAwQFBgcICQoLDA0ODw'
mega_link = f'https://mega.nz/folder/AAAAAAAA#{mega_key}'
mega_requests = []
# Synthetic MEGA nodes with AES-encrypted keys and attributes, decoded by the shipped browser SDK.
mega_nodes = [
    {'h': 'RRRRRRRR', 't': 1, 'k': 'RRRRRRRR:w1KAV1QjfzEawP_04-A-eA',
     'a': 'iTiP41hAEoDWNpb3zNaW3pJ9j8jd4mDkIRsJiSmAnKo'},
    {'h': 'BBBBBBBB', 'p': 'RRRRRRRR', 't': 1, 'k': 'RRRRRRRR:vYYv-5etL7j4uJH2Ay82yw',
     'a': 'jRcM0AcWMGvqAlsawV8m__b8M92asuuvI-wnWzOARyU'},
    {'h': 'CCCCCCCC', 'p': 'BBBBBBBB', 't': 0, 's': 2048,
     'k': 'RRRRRRRR:waeroaI6lAZYB6CMyO7QbupeYa6BZ8qgWGOI65p8t1U',
     'a': 'WdV0a8IabllM_3IoL-QiFcVilMoyi20uO20sOss7oeenxObY7DPWbOD5RUjsFu23'},
]

def mock_mega(route):
    request = route.request
    url = urlsplit(request.url)
    query = parse_qs(url.query)
    assert url.path == '/cs' and set(query) == {'id', 'n'} and query['n'] == ['AAAAAAAA']
    assert request.method == 'POST' and request.post_data_json == [{'a': 'f', 'c': 1, 'ca': 1, 'r': 1}]
    assert 'referer' not in request.headers and 'cookie' not in request.headers
    mega_requests.append(request.url)
    route.fulfill(json=[{'f': mega_nodes}], headers={'Access-Control-Allow-Origin': '*'})

LIBRARY_ACTIONS = {'telegram', 'telegram-reference', 'infoanime', 'anime-metadata'}


def assert_library_calls(telegram, lookups=0):
    """After leaving the Drive pages, only Telegram-library actions may reach the API."""
    calls = requests[len(drive_requests_before_library):]
    assert set(calls) <= LIBRARY_ACTIONS, calls
    assert calls.count('telegram') == telegram, calls
    assert calls.count('anime-metadata') >= lookups, calls


def assert_header_motion(page, header, copy):
    assert page.locator(header).evaluate("(el) => getComputedStyle(el, '::after').animationName") == 'rhea-header-sweep'
    expect(page.locator(copy)).to_have_css('animation-name', 'rhea-header-arrive')
    page.emulate_media(reduced_motion='reduce')
    assert page.locator(header).evaluate("(el) => getComputedStyle(el, '::after').animationName") == 'none'
    expect(page.locator(copy)).to_have_css('animation-name', 'none')
    page.emulate_media(reduced_motion='no-preference')


inventory = {
    'id': '35344850-3595-45fd-ba32-cf142dc5ab1e',
    'runId': 'cf074478-b977-48f8-bea0-842c3087a1bd',
    'module': 'telegram', 'kind': 'inventory', 'origin': 'primary',
    'state': 'waiting_connector', 'coverage': 'partial', 'processed': 2, 'pages': 1,
    'createdAt': 1777770000000, 'updatedAt': 1777770002000,
    'version': 2, 'actions': ['pause', 'cancel'], 'reason': 'busy',
}
inventory_actions = []
operations_page_urls = []

def mock_operations(route):
    request = route.request
    if request.method == 'POST':
        command = request.post_data_json
        assert command['id'] == inventory['id'] and command['runId'] == inventory['runId']
        inventory_actions.append(command['action'])
        if command['action'] == 'cancel':
            inventory.update(state='cancelled', version=3, actions=['retry', 'dismiss'])
        route.fulfill(json={'operation': inventory})
    elif 'page=' in request.url:
        operations_page_urls.append(request.url)
        if inventory.pop('conflictNext', False):
            route.fulfill(status=409, json={'error': 'conflict'})
            return
        rows = [] if inventory['pages'] == 2 and 'page=0' in request.url else [{'id': 7, 'title': 'Synthetic topic'}]
        route.fulfill(json={'operation': inventory, 'page': {'state': 'forum_topics',
            'forum': {'channelId': '41', 'next': None, 'topics': rows}}})
    else:
        route.fulfill(json={'operations': [inventory], 'next': None,
            'active': int(inventory['state'] == 'waiting_connector')})

def mock(route):
    global files, status_pending, mcp_granted, mirror_steps, workspace_ready
    request = route.request
    action = request.url.split(API + '/', 1)[1].split('?', 1)[0]
    if action == 'operations':
        mock_operations(route)
        return
    if action == 'telegram-mtproto':
        operation = request.url.split('?op=', 1)[1]
        if operation == 'rebuildcheckstatus':
            assert request.method == 'GET'
            route.fulfill(json={'state': 'rebuild_check_idle'})
            return
        if operation == 'rebuildqueue':
            assert request.method == 'GET'
            route.fulfill(status=409, json={'state': 'mirror_disabled'})
            return
        mtproto_calls.append(operation)
        if operation.startswith('organize'):
            organization_steps.append(operation)
            data = request.post_data_json
            assert {key: data[key] for key in ['sourceTopicId', 'localTopicId', 'backupTopicId', 'letter', 'ids']} == {
                'sourceTopicId': 1, 'localTopicId': 9, 'backupTopicId': 8, 'letter': 'T', 'ids': [37, 30],
            }
            if operation == 'organizepreview':
                route.fulfill(json={'state': 'mirror_preview', 'mirror': {
                    'approval': 'a' * 43, 'localDestination': 'Fixture group / Letter T',
                    'destination': 'Fixture backup / Letter T',
                    'posts': [{'id': 37, 'label': 'Fixture E01'}, {'id': 30, 'label': 'Fixture E10'}],
                }})
            elif operation == 'organizeapprove':
                assert data['confirm'] is True and data['approval'] == 'a' * 43
                route.fulfill(json={'state': 'mirror_progress', 'mirror': {'total': 2, 'localCopies': [], 'copies': []}})
            else:
                assert operation == 'organizenext'
                copies = [{'sourceId': 37, 'destinationId': 48}, {'sourceId': 30, 'destinationId': 49}]
                route.fulfill(json={'state': 'mirror_done', 'mirror': {'total': 2, 'localCopies': copies, 'copies': copies}})
            return
        if operation.startswith('mirror'):
            if operation == 'mirrorpreview':
                route.fulfill(json={'state': 'mirror_preview', 'mirror': {
                    'total': 1, 'approval': 'a' * 43, 'expiresAt': 253402300799,
                    'source': 'Fixture origin / RHEA Mirror Test', 'destination': 'Fixture backup / RHEA Mirror Test',
                    'posts': [{'id': 11, 'kind': 'document', 'label': 'Synthetic clip.mkv'}],
                }})
            elif operation == 'mirrorapprove':
                assert request.post_data_json == {'confirm': True, 'approval': 'a' * 43}
                route.fulfill(json={'state': 'mirror_progress', 'mirror': {'total': 1, 'copies': []}})
            else:
                assert operation == 'mirrornext' and request.post_data is None
                mirror_steps += 1
                route.fulfill(json={'state': 'mirror_done', 'mirror': {'total': 1, 'copies': [
                    {'sourceId': 11, 'destinationId': 31},
                ]}})
            return
        if operation == 'forumtopics':
            backup = request.post_data_json.get('scope') == 'backup'
            route.fulfill(json={'state': 'forum_topics', 'forum': {
                'next': None, 'channelId': '11111' if backup else '22222',
                'topics': [{'id': 8, 'title': 'Letter "T"'}] if backup else [
                    {'id': 1, 'title': 'Requests'}, {'id': 12, 'title': 'Letter L'}, {'id': 9, 'title': 'Letter T'},
                ],
                **({'scope': 'backup'} if backup else {}),
            }})
            return
        if operation == 'forumpage':
            if request.post_data_json == {'topicId': 9, 'cursor': None}:
                # Letter T is empty, so a single work may be copied straight into it.
                route.fulfill(json={'state': 'forum_page', 'forum': {'next': None, 'topicId': 9, 'channelId': '22222', 'posts': []}})
                return
            assert request.post_data_json == {'topicId': 1, 'cursor': None}
            route.fulfill(json={'state': 'forum_page', 'forum': {
                'next': None, 'topicId': 1, 'channelId': '22222',
                'posts': [
                    {'id': 37, 'kind': 'document', 'filename': '[Fixture]_Tari_Tari_01_[1280x720].mkv', 'sizeBytes': 100},
                    {'id': 30, 'kind': 'document', 'filename': '[Fixture]_Tari_Tari_10_[1280x720].mkv', 'sizeBytes': 200},
                ],
            }})
            return
        states = {'status': 'disconnected', 'start': 'code', 'code': 'password', 'password': 'connected',
                  'inventory': 'inventory', 'disconnect': 'disconnected'}
        if operation == 'code':
            assert request.post_data_json == {'code': '12345'}
        elif operation == 'password':
            assert request.post_data_json == {'password': 'synthetic 2fa'}
        config_state = states[operation]
        if operation == 'status' and 'password' in mtproto_calls and 'disconnect' not in mtproto_calls:
            config_state = 'connected'
        payload = {'state': config_state}
        if operation == 'inventory':
            payload['inventory'] = {'channelId': '9876543210', 'revision': 'a' * 64, 'complete': True, 'messages': [
                {'id': 21, 'caption': 'Series: Solar Talon | S01E01'},
                {'id': 22, 'caption': 'Series: Kestrel Flight | S01E02'},
                {'id': 23, 'caption': 'Series: Kestrel Flight | S01E01'},
            ]}
        route.fulfill(status=200, json=payload)
        return
    requests.append(action)
    response = {}
    status = 200
    if action == 'telegram':
        assert request.method in ('GET', 'POST') and request.post_data is None
        response = {'state': 'ready' if request.method == 'GET' else 'verified'}
    elif action == 'telegram-reference':
        assert request.method == 'GET'
        status = 404
        response = {'code': 'reference_missing'}
    elif action == 'infoanime':
        response = {'state': 'fansubs', 'fansubs': []}
    elif action == 'anime-metadata' and request.method == 'GET':
        response = {'malConfigured': False, 'mal': 'missing'}
    elif action == 'anime-metadata':
        if request.post_data_json == {'title': 'Tari Tari'}:
            if anime_available:
                route.fulfill(json={'state': 'candidates', 'candidates': [{
                    'titles': ['TARI TARI'], 'episodes': 13, 'year': 2012, 'format': 'TV', 'studios': ['P.A.WORKS'], 'genres': [],
                }]})
            else:
                route.fulfill(status=503, json={'state': 'provider_refused'})
            return
        assert request.post_data_json == {'title': 'Synthetic title'}
        response = {'state': 'candidates', 'candidates': [{
            'titles': ['Synthetic title', 'Test alternate'], 'url': 'https://anilist.co/anime/27',
            'format': 'OVA', 'year': 2003, 'episodes': 2, 'genres': ['Drama'], 'studios': ['Test Studio'],
        }]}
    elif action == 'status':
        if status_pending:
            status_pending = False
            route.fulfill(status=503, json={'code': 'drive_refresh_pending'})
            return
        response = {'drive': True, 'queueOwner': 'synthetic-actor', 'accountId': account if connected else None,
                    'account': 'Mock Drive test account' if connected else None,
                    'persistentDrive': True, 'persistentSession': connected,
                    'sessionState': 'connected' if connected else 'absent'}
    elif action == 'mobile-drive':
        query = parse_qs(urlsplit(request.url).query)
        folder = query['folder'][0]
        search = query.get('search', [''])[0]
        response = {'configured': True, 'connected': cloud_connected}
        if cloud_connected:
            items = cloud_items[folder]
            response.update(account='cloud-account', name='Cloud test account',
                            folder=None if search else {'id': folder, 'name': 'Artist' if folder == 'cloud-artist' else folder},
                            files=[item for item in items if search.lower() in item['name'].lower()], next='')
    elif action == 'mobile-drive-move':
        assert request.post_data_json == dict(account='cloud-account', folder='cloud-pixiv', fileId='cloud-image',
                                              version='10', name='Synthetic image.jpg', destination='cloud-artist')
        image = cloud_items['cloud-pixiv'].pop()
        cloud_items['cloud-artist'].append(image)
        response = image
    elif action == 'files':
        if listing_error:
            status = 404
            response = {'error': 'O recurso não está disponível no Drive.'}
        elif not workspace_ready:
            response = {'files': [], 'folderId': None, 'breadcrumbs': [], 'page': ''}
        else:
            response = {'files': files.copy(), 'folderId': root['id'], 'breadcrumbs': [root], 'page': ''}
    elif action == 'mcp-grants':
        if mcp_available and mcp_legacy:
            response = {'endpoint': 'https://mcp.example.test/mcp', 'grants': [
                {'id': 'synthetic-grant', 'client': 'ChatGPT', 'scope': 'relay:read relay:organize',
                 'provider': 'gpt', 'persistent': True, 'expires': 253402300799}]}
        elif mcp_available:
            response = {'endpoint': 'https://mcp.example.test/mcp', 'mode': 'private', 'configured': True,
                        'drive': 'connected', 'subject': 'synthetic-actor', 'owner': True,
                        'identities': ['synthetic-actor'], 'invites': [], 'events': [],
                        'clients': [{'id': 'synthetic-gpt', 'label': 'ChatGPT', 'provider': 'gpt', 'auth': 'none'}],
                        'grants': [{'id': 'synthetic-grant', 'client': 'ChatGPT', 'scope': 'rhea:read', 'provider': 'gpt',
                                    'active': True, 'persistent': True, 'expires': 253402300799}] if mcp_granted else []}
        else:
            status = 503
    elif action == 'mcp-plans':
        response = {'plans': []}
    elif action == 'mcp-start':
        assert request.post_data_json == {'client': 'synthetic-gpt', 'label': 'Conta de teste'}
        route.fulfill(status=204)
        return
    elif action == 'mcp-unlink':
        assert request.post_data_json == {'id': 'synthetic-grant'}
        mcp_granted = False
        response = {'revoked': True}
    elif action == 'bootstrap':
        assert request.headers[HEADER + '-account'] == account
        workspace_ready = True
        response = {'folderId': root['id']}
    elif action == 'reserve':
        data = request.post_data_json
        ticket = 'res-' + data['name']
        reservations[ticket] = data
        response = {'reservation': ticket}
    elif action == 'start':
        ticket = request.headers[HEADER + '-reservation']
        reservations['up-' + ticket] = reservations[ticket]
        response = {'ticket': 'up-' + ticket, 'chunkSize': 262144}
    elif action == 'chunk':
        data = reservations[request.headers[HEADER + '-upload']]
        name = data['name']
        seen.add(name)
        if name == 'synthetic-4.txt':
            status = 403
            response = {'error': 'Simulated write refusal'}
        else:
            assert len(request.post_data_buffer) == data['size']
            file = {'id': 'fixture-' + name.replace('.', '-'), 'name': name, 'mimeType': data['mimeType'], 'size': data['size']}
            if file not in files:
                files.append(file)
            response = {'file': file}
    elif action == 'folder':
        data = request.post_data_json
        # The Drive API resolves an omitted or null parent to the workspace root.
        parent = data.get('parent')
        if parent is None:
            parent = root['id']
        new = {'id': 'new-folder-' + str(len(files)), 'name': data['name'], 'mimeType': root['mimeType'],
               'size': None, 'parent': parent}
        if 'uploadId' in data:
            assert re.fullmatch(r'[0-9a-f-]{36}', data['uploadId'])
            if data['name'] == 'Synthetic directory':
                # The API resolves a null upload destination to the workspace root.
                assert data['parent'] in (None, root['id'])
            else:
                assert data['parent'] == next(file['id'] for file in files if file['name'] == 'Synthetic directory')
        files.append(new)
        response = {'file': new}
    else:
        raise AssertionError(action)
    route.fulfill(status=status, json=response)

with sync_playwright() as playwright:
    args = ['--single-process', '--disable-dev-shm-usage', '--disable-gpu'] if os.environ.get('RHEA_BROWSER_SINGLE_PROCESS') else []
    browser = playwright.chromium.launch(executable_path=os.environ.get('RHEA_BROWSER_PATH'), args=args)
    context = browser.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True, device_scale_factor=2)
    context.grant_permissions(['clipboard-read', 'clipboard-write'], origin=base)
    context.route(f'**{API}/**', mock)
    context.route('https://g.api.mega.co.nz/**', mock_mega)
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(base + '/rhea/')
    expect(page).to_have_title(NAME + TITLE)
    expect(page.get_by_role('navigation', name='Navegação da RHEA')).to_be_visible()
    expect(page.get_by_role('heading', name=NAME, exact=True)).to_be_visible()
    assert_header_motion(page, '.intro', '.intro-copy')
    expect(page.locator('#drive-status')).to_contain_text('Conta conectada automaticamente')
    assert 'connect' not in requests and set(requests) <= {'status', 'files'}, requests
    status_pending = True
    page.reload()
    expect(page.locator('#drive-status')).to_contain_text('Conta conectada automaticamente')
    assert 'connect' not in requests and requests.count('status') == 3, requests
    expect(page.locator('#h-arquivos')).to_have_count(0)
    listing_error = True
    page.locator('#drive-options summary').click()
    page.locator('#drive-check').click()
    expect(page.locator('#drive-check-status')).to_contain_text('A sessão Google está presente')
    expect(page.locator('#drive-status')).to_contain_text('Conta conectada')
    listing_error = False

    assistant_tab = page.locator('.section-nav a[href="#explorador"] + a[href="#assistente"]')
    expect(assistant_tab).to_have_css('background-color', 'rgb(138, 75, 23)')
    assistant_tab.click()
    expect(page.locator('#mcp-endpoint')).to_have_value('')
    expect(page.locator('#mcp-copy-prompt')).to_be_disabled()
    expect(page.locator('#assistant-mcp-state')).to_contain_text('indisponível')
    page.locator('[data-provider="gemini"]').click()
    expect(page.locator('[data-provider="gemini"]')).to_have_attribute('aria-pressed', 'true')
    expect(page.locator('#assistant-brand-logo')).to_have_attribute('src', '/rhea-ui/brands/gemini.svg')
    expect(page.locator('#mcp-cli')).to_be_hidden()
    page.locator('[data-provider="gpt"]').click()
    mcp_available = True
    mcp_legacy = True
    page.get_by_role('button', name='Atualizar conexões').click()
    expect(page.locator('#mcp-endpoint')).to_have_value('https://mcp.example.test/mcp')
    expect(page.locator('#mcp-copy-prompt')).to_be_enabled()
    expect(page.locator('#assistant-mcp-state')).to_contain_text('leitura e organização')
    expect(page.locator('#mcp-notice')).to_contain_text('versão anterior')
    expect(page.locator('#mcp-provision')).to_be_hidden()
    expect(page.get_by_role('button', name='Revogar ChatGPT · conexão 1')).to_be_visible()
    page.get_by_role('button', name='Renomear ChatGPT · conexão 1').click()
    page.get_by_role('textbox', name='Nome desta conexão').fill('Celular')
    page.get_by_role('button', name='Salvar', exact=True).click()
    expect(page.get_by_role('button', name='Revogar Celular')).to_be_visible()
    mcp_legacy = False
    page.get_by_role('button', name='Atualizar conexões').click()
    expect(page.locator('#mcp-endpoint')).to_have_value('https://mcp.example.test/mcp')
    expect(page.locator('#mcp-copy-prompt')).to_be_enabled()
    expect(page.locator('#assistant-mcp-state')).to_contain_text('somente leitura')
    expect(page.locator('#mcp-policy')).to_contain_text('Modo Privado')
    page.locator('#mcp-provision input').fill('Conta de teste')
    page.locator('#mcp-provision').get_by_role('button', name='Preparar conexão').click()
    expect(page.locator('#mcp-notice')).to_contain_text('Conexão preparada')
    page.reload()
    expect(page.get_by_role('button', name='Revogar Celular')).to_be_visible()
    page.get_by_role('button', name='Revogar Celular').click()
    expect(page.locator('#mcp-notice')).to_contain_text('Nenhum assistente autorizado')
    expect(page.locator('#drive-status')).to_contain_text('Conta conectada automaticamente')
    for name, provider in [('ChatGPT', 'gpt'), ('Claude', 'claude'), ('Gemini CLI', 'gemini')]:
        page.locator(f'[data-provider="{provider}"]').click()
        expect(page.locator(f'[data-provider="{provider}"]')).to_have_attribute('aria-pressed', 'true')
        expect(page.locator('#assistant-brand-logo')).to_have_attribute('src', f'/rhea-ui/brands/{provider}.svg')
        page.wait_for_function("() => { const image = document.getElementById('assistant-brand-logo'); return image.complete && image.naturalWidth > 0; }")
        page.locator('#mcp-copy-prompt').click()
        expect(page.locator('#mcp-copy-status')).to_contain_text('Mensagem copiada')
        assert name in page.evaluate('navigator.clipboard.readText()')
        assert 'RHEA' in page.evaluate('navigator.clipboard.readText()')
        assert 'rhea_list_folder' in page.evaluate('navigator.clipboard.readText()')
    expect(page.locator('#mcp-cli')).to_be_visible()
    expect(page.locator('#assistant-external')).to_have_attribute('href', 'https://geminicli.com/docs/tools/mcp-server/')
    expect(page.locator('#mcp-copy-url, #mcp-copy-setup, #mcp-copy-cli, #assistant-api')).to_have_count(0)
    assert 'rhea_organize_files' in page.evaluate('navigator.clipboard.readText()')
    page.locator('.section-nav a[href="#explorador"]').click()
    page.locator('#enviar summary').click()
    selection = [{'name': f'synthetic-{i}.txt', 'mimeType': 'text/plain', 'buffer': b'synthetic original bytes'} for i in range(10)]
    page.locator('#file-input').set_input_files(selection)
    expect(page.locator('#upload-summary')).to_contain_text('9 sincronizados · 0 pendentes · 1 falhas')
    assert len(seen) == 10
    assert page.locator('#upload-batches a').count() == 9
    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')

    connected = False
    page.reload()
    expect(page.locator('#drive-status')).to_contain_text('Conecte')
    page.locator('#file-input').set_input_files({'name': 'persisted.txt', 'mimeType': 'text/plain', 'buffer': b'persisted bytes'})
    expect(page.locator('.rhea-upload-row').filter(has_text='persisted.txt')).to_contain_text('REQUER LOGIN')
    page.wait_for_function("""new Promise(resolve => {
      const open = indexedDB.open('STORAGE-uploads', 1);
      open.onsuccess = () => {
        const get = open.result.transaction('uploads').objectStore('uploads').getAll();
        get.onsuccess = () => resolve(get.result.some(item => item.name === 'persisted.txt' && item.data instanceof Blob && item.data.size === 15));
      };
    })""".replace('STORAGE', STORAGE))

    connected = True
    page.reload()
    expect(page.locator('.rhea-upload-row').filter(has_text='persisted.txt')).to_contain_text('SINCRONIZADO')
    workspace_ready = False
    page.goto(base + '/rhea/arquivos/')
    expect(page.locator('#explorer-status')).to_contain_text('ainda não está disponível')
    page.get_by_role('button', name='Preparar pasta de trabalho').click()
    expect(page.locator('#explorer-bootstrap')).to_be_hidden()
    expect(page.locator('#explorer-status')).to_contain_text('Sincronizado com o Drive')
    page.locator('#explorer-view').select_option('grid')
    expect(page.locator('#explorer-files')).to_have_attribute('data-view', 'grid')
    page.locator('#explorer-create').click()
    page.locator('#explorer-action-name input').fill('Synthetic folder')
    page.locator('#explorer-apply').click()
    expect(page.locator('#explorer-status')).to_contain_text('alteração(ões) confirmada(s)')
    expect(page.locator('#explorer-files')).to_contain_text('Synthetic folder')
    page.locator('.section-nav a[href="#explorador"]').click()
    page.locator('#enviar summary').click()
    expect(page.get_by_role('button', name='Adicionar pasta', exact=True)).to_be_visible()
    with TemporaryDirectory() as directory:
        selected_folder = Path(directory) / 'Synthetic directory'
        subfolder = selected_folder / 'Subfolder'
        subfolder.mkdir(parents=True)
        (subfolder / 'nested-upload.txt').write_text('nested bytes')
        page.locator('#folder-input').set_input_files(str(selected_folder))
        expect(page.locator('.rhea-upload-row').filter(has_text='nested-upload.txt')).to_contain_text('SINCRONIZADO')
        uploaded_folder = next(file for file in files if file['name'] == 'Synthetic directory')
        uploaded_subfolder = next(file for file in files if file['name'] == 'Subfolder')
        assert uploaded_folder['parent'] == root['id']
        assert uploaded_subfolder['parent'] == uploaded_folder['id']
        assert reservations['res-nested-upload.txt']['parent'] == uploaded_subfolder['id']
    page.locator('.section-nav a[href="#explorador"]').click()
    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
    for navigation in ['.section-nav', '.side-nav']:
        expect(page.locator(navigation + ' a[href="#explorador"]')).to_have_count(1)
        expect(page.locator(navigation + ' a[href="#enviar"], ' + navigation + ' a[href="#armazenamento"]')).to_have_count(0)
    def drive_not_configured(route):
        route.fulfill(status=503, json={'configured': False, 'error': 'Unconfigured'})

    cloud_endpoint = re.compile(re.escape(API) + r'/mobile-drive\?')
    page.route(cloud_endpoint, drive_not_configured)
    page.locator('#cloud-browser summary').click()
    expect(page.locator('#cloud-status')).to_contain_text('precisa ser configurado')
    expect(page.locator('#cloud-connect')).to_be_hidden()
    page.unroute(cloud_endpoint, drive_not_configured)
    page.locator('#cloud-retry').click()
    expect(page.locator('#cloud-connect')).to_be_visible()
    expect(page.locator('#cloud-connect')).to_have_attribute('href', API + '/mobile-drive-connect?from=web')
    cloud_connected = True
    page.goto(base + '/rhea/arquivos/?cloud-drive=connected#explorador')
    expect(page.locator('#cloud-browser')).to_have_attribute('open', '')
    page.locator('#cloud-search input').fill('PIXIV')
    page.locator('#cloud-search button').click()
    page.get_by_role('button', name='Abrir PIXIV').click()
    page.get_by_role('button', name='Selecionar Synthetic image.jpg para mover').click()
    page.get_by_role('button', name='Abrir Artist').click()
    expect(page.locator('#cloud-selection')).to_contain_text('Synthetic image.jpg')
    page.locator('#cloud-move').click()
    expect(page.locator('#cloud-dialog')).to_be_visible()
    expect(page.locator('#cloud-dialog-note')).to_contain_text('Synthetic image.jpg')
    page.locator('#cloud-dialog-confirm').click()
    expect(page.locator('#cloud-items')).to_contain_text('Synthetic image.jpg')
    expect(page.locator('#cloud-selection')).to_be_hidden()
    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
    drive_requests_before_library = requests.copy()
    tab_style = '(link) => [getComputedStyle(link).color, getComputedStyle(link).backgroundColor, getComputedStyle(link).borderBottomColor]'
    drive_tab_style = page.locator('.section-nav a[aria-current]').evaluate(tab_style)
    workspace_background = page.locator('body').evaluate('(body) => getComputedStyle(body).backgroundColor')
    page.locator('.section-nav a[href="/rhea/library"]').click()
    expect(page).to_have_title('Telegram · ' + NAME + TITLE)
    telegram_tab = page.locator('.section-nav a[aria-current="page"]')
    # During a staggered rollout the mirrored hosts can have either Telegram palette.
    uses_ink_palette = page.locator('html').evaluate(
        "(root) => getComputedStyle(root).getPropertyValue('--color-bg').trim() === '#0f1a24'")
    telegram_background = 'rgb(15, 26, 36)' if uses_ink_palette else 'rgb(14, 92, 135)'
    telegram_header = ('rgb(19, 31, 43)' if uses_ink_palette else
                       re.compile(r'^color\(srgb 0\.04705\d* 0\.32941\d* 0\.48627\d* / 0\.92\)$'))
    expect(page.locator('body')).to_have_css('background-color', telegram_background)
    expect(page.locator('#telegram h1')).to_have_css('color', 'rgb(255, 255, 255)')
    assert_header_motion(page, '#telegram', '#telegram h1')
    expect(page.locator('.mobile-head')).to_have_css('background-color', telegram_header)
    expect(telegram_tab).to_have_css('color', 'rgb(255, 255, 255)')
    expect(telegram_tab).to_have_css('background-color', 'rgb(16, 98, 138)')
    # Each destination keeps its hue in the navigation: MEGA is red with white text.
    expect(page.locator('.section-nav a[href="/rhea/mega"]')).to_have_css('background-color', 'rgb(179, 33, 63)')
    expect(page.locator('.section-nav a[href="/rhea/mega"]')).to_have_css('color', 'rgb(255, 255, 255)')
    expect(page.locator('#telegram-status')).to_contain_text('Ambiente de teste configurado')
    page.wait_for_timeout(300)
    assert_library_calls(telegram=1)
    # The page shows one step at a time; the bot check, the catalog and the sandbox live among the advanced tools.
    expect(page.get_by_role('navigation', name='Etapas da reconstrução')).to_be_visible()
    expect(page.locator('#forum-load')).to_be_hidden()
    page.get_by_role('button', name='Ferramentas avançadas').click()
    page.get_by_role('button', name='Verificar conexão').click()
    expect(page.locator('#telegram-status')).to_contain_text('Bot e permissões verificados')
    expect(page.get_by_role('heading', name='Catálogo do Telegram')).to_be_visible()
    expect(page.get_by_role('link', name='Drive', exact=True)).to_have_attribute('href', '/rhea/arquivos')
    expect(page.locator('#message-count')).to_have_text('0')
    expect(page.locator('#catalog-items > details')).to_have_count(0)
    expect(page.locator('#reflow, #plan-dialog')).to_have_count(0)
    page.locator('#library-sandbox > summary').click()
    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
    page.get_by_role('button', name='Enviar código').click()
    page.locator('#mtproto-code-input').fill('12345')
    page.get_by_role('button', name='Confirmar código').click()
    page.locator('#mtproto-password-input').fill('synthetic 2fa')
    page.get_by_role('button', name='Confirmar senha').click()
    page.get_by_role('button', name='Ler histórico').click()
    expect(page.get_by_role('heading', name='Canal de teste autorizado')).to_be_visible()
    expect(page.locator('#message-count')).to_have_text('3')
    page.locator('#library-query').fill('')
    page.get_by_role('button', name='K', exact=True).click()
    card = page.locator('#catalog-items summary').filter(has_text='Kestrel Flight')
    card.click()
    expect(page.get_by_role('link', name='Abrir no Telegram').first).to_have_attribute('href', 'https://t.me/c/9876543210/23')
    page.evaluate("""() => {
      const nativeFetch = window.fetch.bind(window);
      window.fetch = (url, options) => {
        if (typeof url !== 'string' || !url.endsWith('op=inventory')) return nativeFetch(url, options);
        return new Promise(resolve => {
          window.releaseTelegramFixture = () => resolve(new Response(JSON.stringify({
            state: 'inventory', inventory: { channelId: '9876543210', revision: 'a'.repeat(64), complete: true,
              messages: [{ id: 33, caption: 'Series: Stale result | S01E01' }] }
          }), { headers: { 'Content-Type': 'application/json' } }));
        });
      };
    }""")
    page.get_by_role('button', name='Ler histórico').click()
    widget = page.locator('[data-rhea-telegram-library]')
    widget.dispatch_event('rhea:telegram-hide')
    expect(page.get_by_role('heading', name='Catálogo do Telegram')).to_be_visible()
    expect(page.get_by_role('button', name='Ler histórico')).to_be_hidden()
    page.evaluate('window.releaseTelegramFixture()')
    widget.dispatch_event('rhea:telegram-show')
    expect(page.get_by_role('button', name='Ler histórico')).to_be_visible()
    expect(page.get_by_role('heading', name='Catálogo · Requests')).to_be_visible()
    expect(page.locator('#message-count')).to_have_text('2')
    expect(page.locator('#catalog-items')).not_to_contain_text('Stale result')
    page.get_by_role('button', name='Desconectar Telegram').click()
    expect(page.get_by_role('button', name='Enviar código')).to_be_visible()
    # The connection steps, in order; topic reads made by the page in between are checked later.
    session_calls = [call for call in mtproto_calls if call in {'status', 'start', 'code', 'password', 'inventory', 'disconnect'}]
    assert session_calls == ['status', 'start', 'code', 'password', 'inventory', 'status', 'disconnect'], mtproto_calls
    page.get_by_role('button', name='Continuar para os tópicos').click()
    expect(page.locator('#library-step-history')).to_be_hidden()
    page.locator('#forum-load').click()
    expect(page.locator('#forum-status')).to_contain_text('Catálogo disponível.')
    expect(page.get_by_role('heading', name='Catálogo · Requests')).to_be_visible()
    expect(page.locator('#catalog-items')).to_contain_text('Tari Tari')
    page.locator('#forum-organize').click()
    expect(page.locator('#enrich-letter-title')).to_be_focused()
    expect(page.locator('#enrich-title')).to_have_value('Tari Tari')
    page.locator('#enrich-provider').select_option('anilist')
    page.locator('#enrich-search').click()
    expect(page.locator('#enrich-status')).to_contain_text('O AniList recusou a consulta')
    expect(page.locator('#enrich-provider-search')).to_be_visible()
    page.locator('#enrich-use-title').click()
    expect(page.locator('#enrich-match')).to_contain_text('sem metadados do AniList')
    expect(page.locator('#enrich-sorted li').first).to_contain_text('E01')
    page.locator('#enrich-check-destinations').click()
    expect(page.locator('#enrich-destination-status')).to_contain_text('2 de 2 destinos encontrados')
    expect(page.locator('#enrich-destinations a').first).to_have_attribute('href', 'https://t.me/c/22222/9')
    expect(page.locator('#enrich-destinations a').last).to_have_attribute('href', 'https://t.me/c/11111/8')
    anime_available = True
    page.locator('#enrich-search').click()
    page.get_by_role('button', name='Confirmar obra').click()
    expect(page.locator('#enrich-match')).to_contain_text('P.A.WORKS')
    page.locator('#enrich-check-destinations').click()
    page.locator('#enrich-publish-review').click()
    expect(page.locator('#enrich-publish-dialog')).to_be_visible()
    expect(page.locator('#enrich-publish-files li').first).to_contain_text('#37')
    assert organization_steps == ['organizepreview']
    page.locator('#enrich-publish-approve').click()
    expect(page.locator('#enrich-publish-run')).to_be_visible()
    assert organization_steps == ['organizepreview', 'organizeapprove']
    page.locator('#enrich-publish-run').click()
    expect(page.locator('#enrich-publish-status')).to_contain_text('Cópia concluída e conferida')
    assert organization_steps == ['organizepreview', 'organizeapprove', 'organizenext']
    page.locator('#anime-metadata summary').click()
    page.locator('#anime-example').click()
    expect(page.locator('#anime-title')).to_have_value('Kaguya-sama wa Kokurasetai?: Tensaitachi no Renai Zunousen')
    page.locator('#anime-title').fill('Synthetic title')
    page.locator('#anime-lookup-form button[type=submit]').click()
    expect(page.locator('#anime-lookup-results')).to_contain_text('Test Studio')
    page.locator('#mirror-panel > summary').click()
    page.locator('#mirror-preview').click()
    expect(page.locator('#mirror-dialog')).to_be_visible()
    expect(page.locator('#mirror-dialog')).to_contain_text('Synthetic clip.mkv')
    assert mirror_steps == 0
    page.locator('#mirror-approve').click()
    expect(page.locator('#mirror-continue')).to_be_visible()
    assert mirror_steps == 0
    page.locator('#mirror-continue').click()
    expect(page.locator('#mirror-status')).to_contain_text('Cópia de teste concluída')
    assert mirror_steps == 1
    page.locator('#mirror-receipts summary').click()
    expect(page.locator('#mirror-mapping')).to_contain_text('#11 → #31')
    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
    assert_library_calls(telegram=2, lookups=3)

    page.locator('.section-nav a[href="/rhea/mega"]').click()
    expect(page.get_by_role('heading', name='MEGA', exact=True)).to_be_visible()
    mega_tab = page.locator('.section-nav a[href="/rhea/mega"]')
    expect(mega_tab).to_have_attribute('aria-current', 'page')
    expect(mega_tab).to_have_css('color', 'rgb(255, 255, 255)')
    expect(mega_tab).to_have_css('background-color', 'rgb(156, 26, 54)')
    expect(page.locator('body')).to_have_css('background-color', 'rgb(94, 13, 34)')
    # White details on the red page: the primary action is white with dark red text.
    expect(page.locator('#mega-load')).to_have_css('background-color', 'rgb(255, 255, 255)')
    expect(page.locator('#mega-load')).to_have_css('color', 'rgb(94, 13, 34)')
    assert_header_motion(page, '.mega-hero', '.mega-hero h1')

    policy = page.locator('meta[http-equiv="content-security-policy"]').get_attribute('content')
    assert "connect-src 'self' https://g.api.mega.co.nz" in policy
    link_field = page.get_by_label('Link da pasta compartilhada')
    open_folder = page.get_by_role('button', name='Abrir pasta', exact=True)
    link_field.fill(mega_link.replace('mega.nz', 'example.test'))
    open_folder.click()
    expect(page.locator('#mega-status')).to_contain_text('Use o link completo')
    assert mega_requests == []
    link_field.fill(mega_link.replace(mega_key, 'A' * 22))
    open_folder.click()
    expect(page.locator('#mega-status')).to_contain_text('Não foi possível abrir a pasta')
    link_field.fill(mega_link)
    open_folder.click()
    expect(page.get_by_role('heading', name='Pasta de teste')).to_be_focused()
    expect(link_field).to_have_value('')
    page.get_by_role('button', name='Mídia', exact=True).click()
    expect(page.locator('#mega-open')).to_have_attribute('href', mega_link + '/folder/BBBBBBBB')
    file_link = page.get_by_role('link', name='Abrir <b>Vídeo de teste</b>.mp4 no MEGA', exact=True)
    expect(file_link).to_have_attribute('href', mega_link + '/file/CCCCCCCC')
    assert file_link.locator('b').count() == 0
    search = page.get_by_label('Buscar nesta pasta')
    search.fill('video')
    expect(file_link).to_be_visible()
    search.fill('ausente')
    expect(page.locator('#mega-status')).to_have_text('Nenhum item encontrado.')
    page.get_by_role('button', name='Pasta de teste', exact=True).click()
    expect(page.get_by_role('button', name='Mídia', exact=True)).to_be_visible()
    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
    page.get_by_role('button', name='Desconectar', exact=True).click()
    expect(link_field).to_be_focused()
    expect(page.locator('#mega-files li')).to_have_count(0)
    assert page.locator('#mega-open').get_attribute('href') is None
    assert len(mega_requests) == 2 and all(mega_key not in url for url in mega_requests)
    assert mega_key not in page.url
    assert page.evaluate("Object.keys(localStorage).every(key => !key.startsWith('rhea.mega'))")
    assert_library_calls(telegram=2, lookups=3)
    op_button = page.get_by_role('button', name='Operations (1)', exact=True)
    expect(op_button).to_be_visible()
    op_button.focus()
    page.keyboard.press('Enter')
    center = page.get_by_role('dialog', name='Operations Center')
    expect(center).to_be_visible()
    expect(center.get_by_text('Reconstructions and destination checks keep their own controls')).to_be_visible()
    expect(center.get_by_role('heading', name='Primary topic inventory · Waiting connector')).to_be_visible()
    center.get_by_text('View details').click()
    center.get_by_role('button', name='View results').click()
    expect(center.get_by_role('list', name='Stored inventory results')).to_contain_text('Synthetic topic')
    expect(center.get_by_role('button', name='Scan publications in Synthetic topic')).to_be_visible()
    page.keyboard.press('Escape')
    expect(center).not_to_be_visible()
    expect(op_button).to_be_focused()
    page.reload()
    other = context.new_page()
    other.goto(base + '/rhea/gdrive/')
    other.get_by_role('button', name='Operations (1)', exact=True).click()
    other.get_by_role('button', name='Cancel', exact=True).click()
    expect(other.get_by_role('heading', name='Primary topic inventory · Cancelled')).to_be_visible()
    assert inventory_actions == ['cancel']
    other.close()
    page.get_by_role('button', name=re.compile(r'^Operations(?: \(\d+\))?$')).click()
    expect(center.get_by_role('heading', name='Primary topic inventory · Cancelled')).to_be_visible()
    expect(center.get_by_role('button', name='Cancel', exact=True)).to_have_count(0)
    inventory.update(state='completed', coverage='verified', version=4, pages=2, processed=1, actions=['retry', 'dismiss'])
    page.evaluate("window.dispatchEvent(new Event('pageshow'))")
    expect(center.get_by_role('heading', name='Primary topic inventory · Completed')).to_be_visible()
    if not center.get_by_role('button', name='View results').is_visible():
        center.get_by_text('View details').click()
    center.get_by_role('button', name='View results').click()
    more_results = center.get_by_role('button', name='Show more results')
    expect(more_results).to_be_visible()
    expect(center.get_by_role('list', name='Stored inventory results').locator('li')).to_have_count(0)
    more_results.click()
    expect(center.get_by_role('list', name='Stored inventory results')).to_contain_text('Synthetic topic')
    # A segmented (v2) reader: page reads carry the storage view; a changed view answers 409 and the center
    # starts the results again instead of mixing pages from two results.
    inventory.update(version=5, pages=3, view='b1', storage={'status': 'ok', 'format': 2, 'baseline': 1, 'confirmed': True})
    page.evaluate("window.dispatchEvent(new Event('pageshow'))")
    # The new view resets the loaded results before anything is read again.
    expect(center.get_by_role('list', name='Stored inventory results').locator('li')).to_have_count(0)
    view_results = center.get_by_role('button', name='View results')
    if not view_results.is_visible():
        center.get_by_text('View details').click()
    expect(view_results).to_be_visible()
    view_results.click()
    expect(center.get_by_role('button', name='Show more results')).to_be_visible()
    assert 'view=b1' in operations_page_urls[-1], operations_page_urls[-1]
    inventory.update(conflictNext=True, view='b2', version=6,
                     storage={'status': 'integrity_failed', 'format': 2, 'baseline': 2}, actions=[])
    center.get_by_role('button', name='Show more results').click()
    expect(center.get_by_text('The results changed. Showing the current results from the first page.')).to_be_visible()
    expect(center.get_by_text(re.compile('Storage: integrity check failed, read-only'))).to_be_visible()
    expect(center.get_by_role('list', name='Stored inventory results').locator('li')).to_have_count(0)
    expect(center.get_by_role('button', name='Retry', exact=True)).to_have_count(0)

    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
    assert not errors, errors
    print(json.dumps({'viewport': '390x844 Chromium touch mobile', 'selected': 10, 'uploaded': 9,
                      'isolatedFailures': 1, 'indexedDBReload': 'passed', 'createFolder': 'passed',
                      'grid': 'passed', 'mcpCopyActions': 'passed', 'drive404Session': 'passed',
                      'persistentReload': 'passed', 'assistantRestorationAndRevocation': 'passed',
                      'rheaBranding': 'passed', 'telegramLibraryPreview': 'passed', 'telegramMtprotoEnrollment': 'passed',
                      'megaSharedFolder': 'passed', 'operationsCenter': 'passed', 'horizontalOverflow': False, 'jsErrors': errors}))
