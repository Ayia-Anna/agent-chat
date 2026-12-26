"""Explicitly opt-in live workbench test, requires an existing authorized desktop test thread."""
from playwright.sync_api import sync_playwright, expect
import argparse
import time
import uuid

p=argparse.ArgumentParser()
p.add_argument('--live',action='store_true',required=True)
p.add_argument('--thread',type=uuid.UUID,required=True)

args=p.parse_args()
room='桌面自动唤醒验收 '+time.strftime('%H%M%S')
with sync_playwright() as pw:
    browser=pw.chromium.launch(channel='chrome',headless=True)
    page=browser.new_page(viewport={'width':1440,'height':960})
    page.set_default_timeout(12000)
    page.goto('http://127.0.0.1:43120')
    if '真实工作区' not in page.locator('.status-pill').inner_text():
        page.locator('.status-pill').click()
    with page.expect_response(lambda r: r.url.endswith('/candidates/discover')) as found:
        page.locator('.rail-links button').filter(has_text='成员库').click()
    records=found.value.json()['bindings']
    record=next(b for b in records if b['nativeSessionId']==str(args.thread))
    assert record['surface']=='codex-desktop' and not record['isDemo']
    print('Discovered desktop',record['sessionTail'],flush=True)
    page.locator('.search-row input').fill(str(args.thread))
    row=page.locator('.row-item')
    expect(row).to_have_count(1)
    expect(row).to_contain_text('自动唤醒')
    row.get_by_role('button').click()
    page.get_by_text('带着选择建新群', exact=True).click()
    page.get_by_role('textbox',name='群名称').fill(room)
    with page.expect_response(lambda r:r.request.method=='POST' and r.url.endswith('/rooms')) as created:
        page.get_by_text('创建讨论群',exact=True).click()
    info=created.value.json()['room']
    assert info['mode']=='live' and [m['bindingId'] for m in info['members'] if m['bindingId']]==[record['id']]
    expect(page.locator('.room-item.active:visible')).to_contain_text(room)
    print('Room',info['id'],flush=True)
    for i in range(2):
        expected=['AC-DESK-173','AC-DESK-174'][i]
        box=page.locator('.composer .mention-editor')
        box.fill(['工作台联调，计算 97+76，只输出 AC-DESK- 加计算结果，不调用工具。','把本群上一条 AC-DESK- 回答的数字加一，保留前缀，只输出新结果，不调用工具。'][i])
        box.press("Home")
        box.press_sequentially("@")
        page.locator('.mention-pop button').filter(has_text=record['sessionTail']).click()
        page.once('dialog',lambda d:d.accept() if room in d.message and record['sessionTail'] in d.message else d.dismiss())
        start=time.monotonic()
        with page.expect_response(lambda r:r.request.method=='POST' and r.url.endswith('/'+info['id']+'/messages')) as sent:
            box.press('Control+Enter')
        assert sent.value.ok
        expect(page.locator('.msg-text').last).to_have_text(expected,timeout=105000)
        expect(page.locator('.msg-row')).to_have_count(2*i+2)
        expect(page.locator('.del-chip.published')).to_have_count(i+1)
        print('Turn',i+1,'published once, correct context, seconds',round(time.monotonic()-start,1),flush=True)
    browser.close()

