"""Check the actual DOM of the exported file, using only the bundled demo.

Requires Python Playwright and its Chromium browser (or CHROMIUM_PATH).
Usage: python tools/smoke-preview.py [screenshot-directory]
"""
import os, re, shutil, subprocess, sys, tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT=Path(__file__).resolve().parents[1]
OUT=Path(sys.argv[1]).resolve() if len(sys.argv)>1 else None

def check(page, width, height):
    page.set_viewport_size({"width":width,"height":height})
    page.emulate_media(reduced_motion="no-preference")
    page.goto(preview.as_uri())
    words=page.locator("#lyricsLayer .txt.base")
    def content(): return re.sub(r"\s+","","".join(words.all_text_contents()))
    def expected(n):
        return re.sub(r"\s+","",page.evaluate("(n)=>JSON.parse(document.querySelector('#demo-data').textContent).lines[n].text",n))
    page.wait_for_function("document.body.classList.contains('is-paused') && document.querySelector('#lyricsLayer .txt.base')")
    assert content()==expected(0),("first line",width,content())
    page.get_by_role("button",name="下一句").click()
    assert content()==expected(1),("long edge line",width,content())
    assert words.count()<=7
    for mode in ["edge","center"]:
        if mode=="center":page.locator("#demo-layout").click()
        assert page.locator("body").get_attribute("data-lyric-layout")==mode
        assert content()==expected(1)
        page.wait_for_timeout(1150)
        controls_y=page.locator(".demo-controls").bounding_box()["y"]
        visible=words.evaluate_all("(els)=>els.map(e=>{const r=e.getBoundingClientRect();return [r.left,r.top,r.right,r.bottom]})")
        for box in visible:
            assert box[0]>=-1 and box[2]<=width+1 and box[1]>=-1 and box[3]<=controls_y+1,("clipped",width,mode,box,controls_y)
        for i,a in enumerate(visible):
            for b in visible[i+1:]:
                w=min(a[2],b[2])-max(a[0],b[0])
                h=min(a[3],b[3])-max(a[1],b[1])
                assert w<=4 or h<=4,("overlapping text",width,mode,a,b)
        if OUT and width>=560:
            page.screenshot(path=str(OUT/f"preview-{mode}-{width}.png"))
    control=page.locator("#demo-play")
    control.click()
    page.wait_for_function("document.body.classList.contains('is-playing')")
    page.wait_for_timeout(300)
    control.click()
    page.wait_for_function("document.body.classList.contains('is-paused')")
    assert page.locator(".token-float").first.evaluate("n=>getComputedStyle(n).animationPlayState")=="paused"
    assert page.locator(".token-float").first.evaluate("n=>getComputedStyle(n).filter")=="none"
    page.get_by_role("button",name="下一句").click()
    assert content()==expected(2),"line after long line"
    assert page.locator(".compact-lyric").count()==0,"short line should return to floating layout"
    page.locator("#demo-seek").fill("1000")
    assert content()==expected(0),"backward scrub"
    for button in ["demo-layout","demo-previous","demo-play","demo-next"]:
        bb=page.locator("#"+button).bounding_box()
        assert 0<=bb["x"]<=width-bb["width"]+1 and bb["y"]<height,("control clipped",width,bb)
    if OUT and width<560:
        page.wait_for_timeout(1150)
        page.screenshot(path=str(OUT/f"preview-mobile-{width}.png"))
    print(f"{width}x{height}: initial / long edge + center / pause + play / next / scrub / controls OK")

if __name__=="__main__":
    if OUT: OUT.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory() as temp,sync_playwright() as pw:
        preview=Path(temp)/"preview.html"
        subprocess.run(["node","tools/make-preview.js",str(preview)],cwd=ROOT,check=True,stdout=subprocess.DEVNULL)
        binary=os.environ.get("CHROMIUM_PATH") or shutil.which("chromium")
        browser=pw.chromium.launch(**({"executable_path":binary} if binary else {}))
        page=browser.new_page()
        errors=[]; page.on("pageerror",lambda error:errors.append(str(error)))
        remote=[]; page.on("request",lambda request: remote.append(request.url) if request.url.startswith(("http:","https:")) else None)
        for size in [(920,560),(560,360),(390,760)]: check(page,*size)
        assert not errors,errors
        assert not remote,remote
        print("No page errors; no outgoing requests.")
        browser.close()
