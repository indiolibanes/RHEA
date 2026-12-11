from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from os import environ
from pathlib import Path
from threading import Thread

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
         "page": f"https://danbooru.donmai.us/posts/{i}", "title": f"Illustration {i}"}
        for i in range(start, end)
    ]


pages = {
    "scroll": {None: (1, 21, 20), 20: (21, 41, None)},
    "bulk": {None: (1, 21, 20), 20: (21, 201, 200), 200: (201, 401, 400), 400: (401, 561, 560)},
}
calls = []


def mock_iris(route):
    data = route.request.post_data_json
    assert data["mode"] == "scan", "Non-scan requests should not be issued while selecting"
    query = data["url"].split("tags=")[-1]
    before = data.get("before")
    calls.append((query, before))
    start, end, more = pages[query][before]
    route.fulfill(json={"platform": "danbooru", "label": f"Danbooru · {query}", "next": more,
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

    search("bulk")
    page.locator("#iris-select").click()
    expect(grid.locator("input:checked")).to_have_count(500)
    expect(page.locator("#iris-status")).to_contain_text("Limite de 500 imagens por ZIP atingido")
    expect(page.locator("#iris-next")).to_be_visible()
    assert calls[2:] == [("bulk", None), ("bulk", 20), ("bulk", 200), ("bulk", 400)], calls
    page.locator("#iris-select").click()
    expect(grid.locator("input:checked")).to_have_count(0)
    browser.close()

server.shutdown()
