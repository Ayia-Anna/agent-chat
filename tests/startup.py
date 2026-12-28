"""Compare built web directories against one seeded, isolated local backend per build."""
import sys,subprocess,statistics
from headless import ROOT,SERVER
from playwright.sync_api import sync_playwright

def measure(browser,folder):
    proc=subprocess.Popen(['node','--input-type=module','-e',SERVER,folder],
        cwd=ROOT,stdout=subprocess.PIPE,text=True,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
    try:
        url=proc.stdout.readline().strip()
        samples=[]; ready=[]
        for _ in range(8):
            page=browser.new_page(viewport={'width':1440,'height':950})
            page.goto(url)
            page.locator('.empty-chat').wait_for()
            ready.append(page.evaluate('performance.now()'))
            page.locator('.rail-links button').filter(has_text='设置').first.click()
            page.locator('.room-item:visible').filter(has_text='工作区模式').wait_for()
            samples.append(page.evaluate("performance.now()"))
            page.close()
        print('fresh median ms to chat',round(statistics.median(ready[1:])),[round(x) for x in ready[1:]])
        print(folder,'fresh context, median ms to settings:',round(statistics.median(samples[1:])),[round(x) for x in samples[1:]])
    finally:
        proc.terminate()
        proc.wait(timeout=8)

if __name__=='__main__':
    with sync_playwright() as pw:
        browser=pw.chromium.launch(channel='chrome',headless=True)
        for folder in sys.argv[1:] or [str(ROOT/'apps/web/dist')]:
            measure(browser,folder)
        browser.close()
