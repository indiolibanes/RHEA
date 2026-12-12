from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from os import environ
from pathlib import Path
from threading import Event, Thread
from time import time
from zipfile import ZipFile
import json

from playwright.sync_api import expect, sync_playwright


close_original = Event()


class QuietServer(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        # Only the intercepted request for the original in flight reaches this server.
        close_original.wait(timeout=25)
        self.close_connection = True


dist = Path(__file__).resolve().parents[1] / "dist"
server = ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietServer, directory=dist))
Thread(target=server.serve_forever, daemon=True).start()
base = f"http://127.0.0.1:{server.server_port}"


def items(start, end):
    return [
        {"name": f"illustration-{i}.png", "token": f"fixture-{i}", "historyKey": f"fixture-{i}",
         "page": f"https://danbooru.donmai.us/posts/{i}", "title": f"Illustration {i}", "postId": i,
         "postedAt": int(time() * 1000), "adult": False}
        for i in range(start, end)
    ]


pages = {
    "scroll": {None: (1, 21, 20), 20: (21, 41, None)},
    "bulk": {None: (1, 21, 20), 20: (21, 201, 200), 200: (201, 401, 400), 400: (401, 561, 560)},
}
calls = []
file_calls = []
watch_calls = []
recovery_calls = []
recoverable = set()
large_calls = []
pause_at_151 = True
png = bytes.fromhex("89504e470d0a1a0a")
pixiv_page = "https://www.pixiv.net/artworks/153057446"
pixiv_lookup_calls = []
pixiv_bookmark_requests = []
pixiv_fixture = {
    "name": "153057446_p0.png", "token": "teine-pixiv", "platform": "pixiv", "page": pixiv_page,
    "pixiv": {"work": "153057446", "key": "pixiv-curation-fixture", "page": pixiv_page},
    "artists": [{"name": "ていね", "id": "120812414"}], "credit": "ていね", "title": "Shorekeeper",
    "width": 2480, "height": 3508, "tags": ["ショアキーパー"], "adult": False,
}


def mock_iris(route):
    data = route.request.post_data_json
    if data["mode"] == "archive-check":
        route.fulfill(json={"ready": True})
        return
    if data["mode"] == "pixiv-candidates":
        token = data["token"]
        pixiv_lookup_calls.append(token)
        if token in ["teine-12731369", "teine-12732210"]:
            route.fulfill(json={"proof": "related_post", "candidates": [pixiv_fixture]})
        else:
            route.fulfill(status=404, json={"error": "Original indisponível no Pixiv"})
        return
    if data["mode"] == "file" and data["token"].startswith("teine-"):
        body = png + (b"fallback" if data["token"] == "teine-12683413" else b"same")
        route.fulfill(content_type="image/png", body=body)
        return
    if data["mode"] == "file" and data["token"].startswith("large-"):
        index = int(data["token"].split("-")[1])
        large_calls.append(index)
        if pause_at_151 and index == 151:
            route.continue_()  # Leave the original in flight in the loopback server until the tab closes.
            return
        route.fulfill(content_type="image/png", body=png + bytes([index]) * (512 * 1024))
        return
    if data["mode"] == "file" and data["token"].startswith("recovery-"):
        token = data["token"]
        recovery_calls.append(token)
        if token in recoverable:
            route.fulfill(content_type="image/png", body=png)
        else:
            route.fulfill(status=404, json={"error": "O original não está disponível."})
        return
    if data["mode"] == "file":
        file_calls.append(data["token"])
        route.fulfill(status=403, json={"error": "Desafio no servidor de mídia", "code": "danbooru_media_challenge"})
        return
    assert data["mode"] == "scan"
    query = data["url"].split("tags=")[-1]
    if query == "lyc0ris_radiat4":
        entries = []
        for index, src in [(12731369, "https://x.com/cl4zziq/status/2130731935895093655"),
                           (12732210, pixiv_page), (12683413, "https://x.com/cl4zziq/status/2128170372688478531")]:
            entry = items(index, index + 1)[0]
            entry.update({"token": f"teine-{index}", "name": f"danbooru-{index}.png",
                          "title": "Shorekeeper", "platform": "danbooru", "source": src})
            entries.append(entry)
        route.fulfill(json={"platform": "danbooru", "label": "Danbooru · lyc0ris_radiat4", "items": entries, "next": None})
        return
    if query == "review":
        entry = items(201, 202)[0]
        entry.update({"token": "recovery-201", "ai": True, "sourceDeleted": True})
        included = data.get("includeDeleted") and not data.get("hideAi")
        unaffected = items(202, 203)
        route.fulfill(json={"platform": "danbooru", "label": "Danbooru · review", "next": None,
                            "items": unaffected + ([entry] if included else []),
                            "omissions": [] if included else [{"postId": 201, "page": entry["page"],
                                "reason": "ai_filter" if data.get("hideAi") else "deleted_available"}]})
        return
    if query == "large":
        large = items(1, 161)
        for item in large:
            item["token"] = item["historyKey"] = "large-" + str(item["postId"])
        route.fulfill(json={"platform": "danbooru", "label": "Danbooru · large", "next": None, "items": large})
        return
    if query == "recovery":
        recovery = items(101, 104)
        for item in recovery:
            item["token"] = "recovery-" + str(item["postId"])
        route.fulfill(json={
            "platform": "danbooru", "label": "Danbooru · recovery", "next": None,
            "items": recovery,
            "omissions": [{"postId": 104, "page": "https://danbooru.donmai.us/posts/104",
                           "reason": "missing_original"}],
        })
        return
    if "after" in data:
        watch_calls.append(data["after"])
        new = items(41, 43) if data["after"] == 40 else []
        if new:
            new[1]["adult"] = True
        route.fulfill(json={"items": new, "follow": {"tag": query, "url": data["url"], "latestId": 42}})
        return
    before = data.get("before")
    calls.append((query, before))
    start, end, more = pages[query][before]
    route.fulfill(json={"platform": "danbooru", "label": f"Danbooru · {query}", "next": more,
                        "follow": {"tag": query, "url": data["url"], "latestId": 40 if query == "scroll" else 560},
                        "filtered": 2, "items": items(start, end)})


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=environ.get("CHROMIUM_EXECUTABLE"))
    page = browser.new_page(viewport={"width": 390, "height": 844})
    page.route("**/api/rhea/iris", mock_iris)
    page.goto(base + "/rhea/iris/")
    grid = page.locator("#iris-grid")

    def search(query):
        page.locator("#iris-url").fill(f"https://danbooru.donmai.us/posts?tags={query}")
        page.locator("#iris-scan").click()
        expect(grid.locator("li")).to_have_count(20)
        expect(page.locator("#iris-status")).to_contain_text("2 imagens filtradas")

    search("scroll")
    grid.locator("input[type=checkbox]").first.check()
    page.locator("#iris-next").scroll_into_view_if_needed()
    expect(grid.locator("li")).to_have_count(40)
    expect(grid.locator("input:checked")).to_have_count(1)
    expect(page.locator("#iris-next")).to_be_hidden()
    assert calls == [("scroll", None), ("scroll", 20)], calls
    page.locator("#iris-follow").click()
    expect(page.locator("#iris-following-status")).to_contain_text("Agora acompanhando scroll")
    page.locator("#iris-following-update").click()
    expect(page.locator("#iris-following-grid li")).to_have_count(1)
    expect(page.locator("#iris-following-grid")).to_contain_text("Illustration 41")
    assert watch_calls == [40], watch_calls
    page.locator("#iris-following-seen").click()
    expect(page.locator("#iris-following-grid li")).to_have_count(0)
    page.reload()
    page.locator("#iris-following-title").click()
    expect(page.locator("#iris-following-tags")).to_contain_text("scroll")
    expect(page.locator("#iris-following-status")).to_contain_text("Nenhuma ilustração nova")
    assert watch_calls == [40, 42], watch_calls

    search("bulk")
    page.locator("#iris-select").click()
    expect(grid.locator("input:checked")).to_have_count(500)
    expect(page.locator("#iris-status")).to_contain_text("Limite de 500 imagens por ZIP atingido")
    expect(page.locator("#iris-next")).to_be_visible()
    assert calls[2:] == [("bulk", None), ("bulk", 20), ("bulk", 200), ("bulk", 400)], calls
    assert file_calls == [], file_calls
    page.locator("#iris-rights").check()
    page.locator("#iris-pack").click()
    expect(page.locator("#iris-pack-status")).to_contain_text("Nenhum ZIP foi criado")
    expect(page.locator("#iris-download")).to_be_hidden()
    assert file_calls == ["fixture-1"], file_calls
    page.locator("#iris-select").click()
    expect(grid.locator("input:checked")).to_have_count(0)
    page.locator("#iris-url").fill("https://danbooru.donmai.us/posts?tags=recovery")
    page.locator("#iris-scan").click()
    expect(grid.locator("li")).to_have_count(3)
    page.locator("#iris-omissions summary").click()
    expect(page.get_by_role("link", name="#104")).to_have_attribute(
        "href", "https://danbooru.donmai.us/posts/104")
    expect(page.locator("#iris-omissions-list")).to_contain_text("A fonte não disponibilizou o arquivo original")
    page.locator("#iris-select").click()
    page.locator("#iris-rights").check()
    recoverable.add("recovery-101")
    page.locator("#iris-pack").click()
    expect(page.locator("#iris-batch-status")).to_contain_text("1 arquivo preparado · 2 arquivos faltantes")
    expect(page.locator("#iris-batch-list li").filter(has_text="illustration-102.png")).to_contain_text(
        "O original não está disponível.")
    assert recovery_calls == ["recovery-101", "recovery-102", "recovery-103"], recovery_calls

    page.locator("#iris-rights").uncheck()
    expect(page.locator("#iris-retry-missing")).to_be_disabled()
    expect(page.locator("#iris-download")).to_be_hidden()
    page.locator("#iris-rights").check()
    recoverable.add("recovery-102")
    page.locator("#iris-retry-missing").click()
    expect(page.locator("#iris-batch-status")).to_contain_text("2 arquivos preparados · 1 arquivo faltante")
    assert recovery_calls[-2:] == ["recovery-102", "recovery-103"], recovery_calls
    expect(page.locator("#iris-download")).to_be_visible()
    with page.expect_download() as download:
        page.locator("#iris-download-missing").click()
    assert download.value.suggested_filename.endswith("-faltantes.zip")
    with ZipFile(download.value.path()) as archive:
        manifest = json.loads(archive.read("origens.json"))
        assert [row["nome_original"] for row in manifest["arquivos"]] == ["illustration-102.png"]
        assert [row["nome"] for row in manifest["ignorados"]] == ["illustration-103.png"]
    expect(page.locator("#iris-batch-status")).to_contain_text("1 download solicitado")

    recoverable.add("recovery-103")
    with page.expect_download() as download:
        page.get_by_role("button", name="Baixar individualmente · illustration-103.png").click()
    assert download.value.suggested_filename.endswith(".png")
    assert download.value.path().read_bytes() == png
    assert recovery_calls[-1] == "recovery-103", recovery_calls
    expect(page.locator("#iris-retry-missing")).to_be_hidden()
    page.locator("#iris-retry-all").click()
    expect(page.locator("#iris-pack-status")).to_contain_text("ZIP pronto com 3 arquivos")
    assert recovery_calls[-3:] == ["recovery-101", "recovery-102", "recovery-103"], recovery_calls
    with page.expect_download() as download:
        page.locator("#iris-download").click()
    with ZipFile(download.value.path()) as archive:
        assert len(json.loads(archive.read("origens.json"))["arquivos"]) == 3
    expect(page.locator("#iris-batch-status")).to_contain_text("3 downloads solicitados")
    page.locator("#iris-url").fill("https://danbooru.donmai.us/posts?tags=review")
    page.locator("#iris-scan").click()
    expect(page.locator("#iris-omissions summary")).to_contain_text("1 publicação sem seleção")
    page.locator("#iris-include-deleted").check()
    expect(grid.locator("li")).to_have_count(2)
    expect(grid).to_contain_text("Ilustração marcada como IA na origem")
    page.locator("#iris-hide-ai").check()
    expect(grid.locator("li")).to_have_count(1)
    expect(page.locator("#iris-omissions summary")).to_contain_text("1 publicação sem seleção")
    page.locator("#iris-hide-ai").uncheck()
    expect(grid.locator("li")).to_have_count(2)
    page.locator("#iris-select-deleted").click()
    expect(grid.locator("input:checked")).to_have_count(1)
    page.locator("#iris-rights").check()
    recoverable.add("recovery-201")
    page.locator("#iris-pack").click()
    expect(page.locator("#iris-pack-status")).to_contain_text("ZIP pronto com 1 arquivo")
    with page.expect_download() as download:
        page.locator("#iris-download").click()
    with ZipFile(download.value.path()) as archive:
        entry = json.loads(archive.read("origens.json"))["arquivos"][0]
        assert entry["arquivo"].startswith("Para revisar/AI/")
        assert entry["excluida_na_origem"] is True
        assert entry["ia"] is True
        assert archive.read(entry["arquivo"]) == png

    page.context.route(pixiv_page, lambda route: route.fulfill(
        content_type="text/html; charset=utf-8", body="<title>Pixiv fixture — ていね</title>"))
    page.context.on("request", lambda request: pixiv_bookmark_requests.append(request.url)
                    if "pixiv.net" in request.url and request.method == "POST" else None)
    page.locator("#iris-url").fill("https://danbooru.donmai.us/posts?tags=lyc0ris_radiat4")
    page.locator("#iris-scan").click()
    expect(grid.locator("li")).to_have_count(3)
    expect(page.locator("#iris-prefer-pixiv")).to_be_checked()
    page.locator("#iris-select").click()
    page.locator("#iris-rights").check()
    page.locator("#iris-pack").click()
    expect(page.locator("#iris-pack-status")).to_contain_text("ZIP pronto com 2 arquivos", timeout=20_000)
    expect(page.locator("#iris-pixiv-curation")).to_be_hidden()
    with page.expect_download() as download:
        page.locator("#iris-download").click()
    with ZipFile(download.value.path()) as archive:
        manifest = json.loads(archive.read("origens.json"))
        originals = {entry["provedor_download"]: entry for entry in manifest["arquivos"]}
        preferred = originals["pixiv"]
        assert preferred["arquivo"].startswith("Pixiv/ていね (120812414)/")
        assert preferred["arquivo_pixiv"] == "153057446_p0.png"
        assert preferred["correspondencia_pixiv"] == "bytes_identicos"
        assert preferred["outras_origens"] == [pixiv_page, "https://danbooru.donmai.us/posts/12732210"]
        assert [preferred["largura"], preferred["altura"]] == [2480, 3508]
        assert archive.read(preferred["arquivo"]) == png + b"same"
        assert originals["danbooru"]["tentativa_pixiv"] == "pixiv_indisponivel"
        assert archive.read(originals["danbooru"]["arquivo"]) == png + b"fallback"
        assert archive.testzip() is None
    assert pixiv_lookup_calls == ["teine-12731369", "teine-12732210", "teine-12683413"]
    expect(page.locator("#iris-pixiv-curation-list > li")).to_have_count(1)
    expect(page.get_by_role("link", name="Abrir obra no Pixiv")).to_have_count(0)
    page.get_by_role("button", name="Confirmar curadoria").click()
    expect(page.get_by_role("button", name="Confirmei o coração privado")).to_be_disabled()
    with page.expect_popup() as work_page:
        page.get_by_role("link", name="Abrir obra no Pixiv").click()
    expect(work_page.value).to_have_title("Pixiv fixture — ていね")
    work_page.value.close()
    page.get_by_role("button", name="Confirmei o coração privado").click()
    expect(page.locator("#iris-pixiv-curation")).to_contain_text("Coração privado confirmado por você")
    assert not pixiv_bookmark_requests
    page.reload()
    page.locator("#iris-resume-zip").click()
    expect(page.locator("#iris-pixiv-curation")).to_contain_text("Coração privado confirmado por você")
    assert len(pixiv_lookup_calls) == 3, pixiv_lookup_calls

    # A separate browser session interrupts preparation just after 150 durable checkpoints.
    context = browser.new_context(viewport={"width": 390, "height": 844})
    large_page = context.new_page()
    large_page.route("**/api/rhea/iris", mock_iris)
    large_page.goto(base + "/rhea/iris/")
    large_page.locator("#iris-url").fill("https://danbooru.donmai.us/posts?tags=large")
    large_page.locator("#iris-scan").click()
    expect(large_page.locator("#iris-grid > li")).to_have_count(160)
    large_page.locator("#iris-select").click()
    large_page.locator("#iris-rights").check()
    large_page.locator("#iris-pack").click()
    expect(large_page.locator("#iris-pack-status")).to_contain_text("Preparando arquivo 151 de 160", timeout=45_000)
    expect(large_page.locator("#iris-resume-status")).to_contain_text("150 de 160 arquivos verificados")
    assert large_calls[:150] == list(range(1, 151)), large_calls
    attempted_151_before_close = len(large_calls) == 151
    large_page.close()
    close_original.set()

    pause_at_151 = False
    reopened = context.new_page()
    reopened.route("**/api/rhea/iris", mock_iris)
    reopened.goto(base + "/rhea/iris/")
    expect(reopened.locator("#iris-resume-status")).to_contain_text("150 de 160 arquivos verificados")
    reopened.locator("#iris-resume-zip").click()
    expect(reopened.locator("#iris-pack-status")).to_contain_text("ZIP pronto com 160 arquivos", timeout=25_000)
    assert large_calls == list(range(1, 151)) + ([151] if attempted_151_before_close else []) + list(range(151, 161)), large_calls
    assert large_calls.count(150) == 1
    with reopened.expect_download() as download:
        reopened.locator("#iris-download").click()
    with ZipFile(download.value.path()) as archive:
        manifest = json.loads(archive.read("origens.json"))
        assert len(manifest["arquivos"]) == 160
        assert len(archive.namelist()) == 161
        assert archive.testzip() is None
        for index, entry in enumerate(manifest["arquivos"], start=1):
            assert archive.read(entry["arquivo"]) == png + bytes([index]) * (512 * 1024)
    reopened.reload()
    expect(reopened.locator("#iris-resume-zip")).to_have_text("Abrir ZIP guardado")
    reopened.locator("#iris-resume-zip").click()
    expect(reopened.locator("#iris-pack-status")).to_contain_text("ZIP pronto com 160 arquivos")
    assert len(large_calls) in [160, 161], large_calls
    browser.close()

server.shutdown()
