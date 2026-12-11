from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from os import environ
from pathlib import Path
from threading import Thread
from time import time

from playwright.sync_api import expect, sync_playwright


class QuietServer(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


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


def mock_iris(route):
    data = route.request.post_data_json
    if data["mode"] == "file":
        file_calls.append(data["token"])
        route.fulfill(status=403, json={"error": "Desafio no servidor de mídia", "code": "danbooru_media_challenge"})
        return
    assert data["mode"] == "scan"
    query = data["url"].split("tags=")[-1]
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
    browser.close()

server.shutdown()
