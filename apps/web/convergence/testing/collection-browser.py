"""Chromium checks for the running, loopback-only collection demo."""
import json
import os
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

output = Path(os.environ.get("RHEA_G_SCREENSHOTS", "/tmp/rhea-iii-g-evidence"))
output.mkdir(parents=True, exist_ok=True)
url = "http://127.0.0.1:" + os.environ.get("RHEA_DEMO_PORT", "4317") + "/rhea/acervo/"
sizes = (320, 360, 390, 430, 768, 1440)
measurements = []
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(
        executable_path=os.environ.get("RHEA_CHROMIUM"), args=["--no-sandbox"]
    )
    for width in sizes:
        context = browser.new_context(viewport={"width": width, "height": 900}, reduced_motion="reduce")
        forbidden = []
        page = context.new_page()
        page.on("request", lambda request: forbidden.append(request.url) if not request.url.startswith(url.split("/rhea/")[0]) else None)
        page.goto(url)
        collection = page.locator("[data-published-collection]")
        expect(collection.get_by_role("button", name="Amber Observatory", exact=True)).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth === innerWidth"), ("overflow", width)
        query = collection.get_by_role("searchbox", name="Search titles")
        expect(query).to_be_visible()
        first = collection.get_by_role("button", name="Amber Observatory", exact=True)
        first.focus()
        first.press("Enter")
        expect(first).to_have_attribute("aria-expanded", "true")
        expect(first).to_be_focused()
        section = collection.get_by_role("button", name="Season 2", exact=True)
        section.focus()
        section.press("Space")
        expect(section).to_be_focused()
        expect(section).to_have_attribute("aria-expanded", "true")
        episode = collection.get_by_role("button", name="Episode 1 · First Light", exact=True)
        episode.click()
        expect(collection.get_by_role("button", name="Restored release", exact=True)).to_be_visible()
        collection.get_by_role("button", name="Archive release", exact=True).click()
        expect(collection.get_by_text("Synthetic occurrence · Telegram opening disabled").first).to_be_visible()
        assert not collection.get_by_role("link", name="Open in Telegram").count()
        assert page.evaluate("document.documentElement.scrollWidth === innerWidth"), ("expanded overflow", width)
        assert first.evaluate("(element) => getComputedStyle(element.closest('li')).animationName === 'none'")
        assert not forbidden, forbidden
        if width in (390, 1440):
            page.screenshot(path=output / f"rhea-cloud-{width}-expanded.png", full_page=True)
            axe = os.environ.get("RHEA_AXE_PATH")
            if axe:
                page.evaluate(Path(axe).read_text())
                violations = page.evaluate("""async () => (await axe.run('[data-published-collection]',
                  {runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa','wcag22aa']}})).violations
                  .map(({id, nodes}) => ({id,nodes:nodes.map(({target})=>target)}))""")
                assert not violations, violations
        measurements.append({"width": width, "searchRequests": page.evaluate(
            "performance.getEntriesByType('resource').filter(x=>x.name.includes('/published-collection')).length"),
            "firstResponseMs": page.evaluate("performance.getEntriesByType('resource').find(x=>x.name.includes('/published-collection')).duration"),
            "scriptBytes": page.evaluate("performance.getEntriesByType('resource').filter(x=>x.initiatorType==='script').reduce((n,x)=>n+x.decodedBodySize,0)")})
        context.close()

    context = browser.new_context(viewport={"width": 1440, "height": 900})
    page = context.new_page()
    page.goto(url)
    collection = page.locator("[data-published-collection]")
    search = collection.get_by_role("searchbox", name="Search titles")
    search.fill("Signal")
    search.press("Enter")
    expect(collection.locator(".published-works > li > p").filter(has_text="Ambiguous identity")).to_have_count(2)
    expect(collection.get_by_text("Amber Observatory", exact=True)).to_have_count(0)
    page.screenshot(path=output / "rhea-cloud-search-ambiguity.png", full_page=True)
    page.get_by_text("Source and synchronization details", exact=True).click()
    expect(collection.get_by_text("History reconciliation pending", exact=False)).to_be_visible()
    page.screenshot(path=output / "rhea-cloud-synchronization.png")
    ops = collection.get_by_role("button", name="Open Operations Center")
    ops.focus()
    ops.press("Enter")
    dialog = page.get_by_role("dialog", name="Operations Center")
    expect(dialog).to_be_visible()
    expect(dialog.get_by_text("Registry reconciliation pending", exact=False)).to_be_visible()
    expect(dialog.get_by_text("Reader synchronization", exact=False)).to_be_visible()
    page.screenshot(path=output / "rhea-cloud-operations.png")
    dialog.get_by_role("button", name="Close Operations Center").click()
    expect(ops).to_be_focused()

    for state, message in (("empty", "No results for these filters."), ("unavailable", "The indexed source is unavailable.")):
        context.add_cookies([{"name":"rhea-demo", "value":state, "domain":"127.0.0.1", "path":"/"}])
        page.goto(url)
        expect(collection.get_by_role("status")).to_have_text(message)
        page.screenshot(path=output / f"rhea-cloud-{state}.png")

    # A second tab preserves its own filter state. A late search is aborted in the first tab.
    context.clear_cookies()
    page.goto(url)
    other = context.new_page()
    other.goto(url + "?collection-q=Blue")
    expect(other.get_by_role("button", name="Blue Tide", exact=True)).to_be_visible()
    page.evaluate("""() => {
      const original = window.fetch;
      window.fetch = (url, options) => String(url).includes('q=slow')
        ? new Promise(resolve => { window.releaseSyntheticSearch = () => resolve(Response.json({
          contract: 'rhea-collection-v1', state: 'ok', items: [], sources: [], next: null
        })); }) : original(url, options);
    }""")
    search.fill("slow")
    search.press("Enter")
    page.wait_for_function("typeof window.releaseSyntheticSearch === 'function'")
    search.fill("Amber")
    search.press("Enter")
    expect(collection.get_by_role("button", name="Amber Observatory", exact=True)).to_be_visible()
    page.evaluate("window.releaseSyntheticSearch()")
    expect(collection.get_by_role("status")).to_contain_text("authorized occurrences")
    expect(collection.get_by_role("button", name="Amber Observatory", exact=True)).to_be_visible()
    expect(other.get_by_role("button", name="Blue Tide", exact=True)).to_be_visible()
    browser.close()
print(json.dumps(measurements, indent=2))
