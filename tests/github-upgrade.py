"""Opt-in Windows regression: v0.2.2 -> v0.2.3 via public GitHub Latest and the old settings page.

Run python -X utf8 tests/github-upgrade.py while v0.2.3 is Latest. Requires
Git tags, the Windows build tools, Python Playwright and Chrome. No real profile
data, visible windows, desktop input, or network stubs. Uses the same signed
archives as the public releases. Test entry points redirect Windows integration
and isolate the desktop processes without modifying the files in either archive.
"""
import base64
from collections import Counter
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import time
import urllib.request
import winreg
import zipfile
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / '.agent-chat-data/build'
API = 'https://api.github.com/repos/Ayia-Anna/agent-chat/releases/'
OLD, NEW = '0.2.2', '0.2.3'
HIDDEN = subprocess.CREATE_NO_WINDOW


def release(path, version):
    request = urllib.request.Request(API + path, headers={'User-Agent': 'Agent-Chat/' + OLD})
    with urllib.request.urlopen(request, timeout=25) as response:
        info = json.load(response)
    assert info['tag_name'] == 'v' + version and not info['draft'] and not info['prerelease'], info['tag_name']
    return next(a for a in info['assets'] if a['name'] == 'AgentChat.acupdate' and a['state'] == 'uploaded')


def sha(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def verify_files(package, folder, asset):
    archive = package.read_bytes()
    assert sha(archive) == asset['digest'] and len(archive) == asset['size']
    with zipfile.ZipFile(io.BytesIO(archive[384:])) as z:
        for name in z.namelist():
            assert (folder / name).read_bytes() == z.read(name), name
        print('Verified release files:', len(z.namelist()), asset['digest'], flush=True)


def source(version, unit):
    return subprocess.check_output(['git', 'show', f'v{version}:apps/desktop/{unit}'],
                                   cwd=ROOT, creationflags=HIDDEN).decode('utf-8-sig')


def build_hosts(tmp, key, port, runtime):
    # The two releases have identical desktop code. Keep the desktop app's
    # real download, version checks, verification, backup, activation and cleanup.
    compiler = Path(os.environ['WINDIR']) / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    hosts = tmp / 'hosts'
    hosts.mkdir()
    for dll in runtime.glob('Microsoft.Web.WebView2.*.dll'):
        shutil.copyfile(dll, hosts / dll.name)
    runner = hosts / 'HiddenDesktop.exe'
    shutil.copyfile(runtime / 'AgentChat.exe.config', Path(str(runner) + '.config'))
    for unit in ['Desktop.cs', 'TrayMenu.cs', 'Setup.cs', 'InstallLayout.cs', 'InstallDialog.cs']:
        text = source(OLD, unit)
        assert source(NEW, unit) == text, unit
        for name in ['LocalApplicationData', 'Programs', 'Startup']:
            (tmp / name).mkdir(exist_ok=True)
            text = text.replace('Environment.GetFolderPath(Environment.SpecialFolder.' + name + ')',
                                '@"' + str(tmp / name) + '"')
        assert 'GetFolderPath' not in text
        text = text.replace(r'Local\AgentChat.', 'Local\\' + tmp.name + '.')
        text = text.replace(r'Software\Microsoft\Windows\CurrentVersion\Uninstall\AgentChat', key)
        if unit == 'Desktop.cs':
            text = text.replace('tray.Visible=true', 'tray.Visible=false')
            text = text.replace('http://127.0.0.1:43120', 'http://127.0.0.1:' + str(port))
            text = text.replace('AppDomain.CurrentDomain.BaseDirectory',
                                'File.ReadAllText(Path.Combine(Root,"active")).Trim()')
            # Both "verify" and "verify-release" still call the original signed payload's Maintenance.exe.
            verifier = str(runtime / 'Maintenance.exe')
            text = text.replace('Path.Combine(Bin,"Maintenance.exe"),"verify', '@"' + verifier + '","verify')
            assert text.count(verifier) == 2 and 'tray.Visible=true' not in text
            text = text.replace('Application.Run(new Desktop());', r"""
            using(var d=new Desktop()){
                d.timer.Stop();
                var handle=d.Handle;
                if(d.Visible || d.tray.Visible)throw new Exception("expected a hidden desktop");
                var limit=Stopwatch.StartNew();
                File.WriteAllText(Path.Combine(Root,"boot-"+BuildVersion),
                    Process.GetCurrentProcess().Id+"|"+String.Join(" ",Environment.GetCommandLineArgs().Skip(1)));
                try{
                    while(!d.closing && !File.Exists(Path.Combine(Root,"stop")) && limit.Elapsed.TotalMinutes<6){
                        var tick=d.Check();
                        while(!tick.IsCompleted){Application.DoEvents();Thread.Sleep(10);}
                        tick.GetAwaiter().GetResult();
                        Thread.Sleep(250);
                    }
                }finally{
                    if(d.service!=null && !d.service.HasExited){
                        d.service.StandardInput.Close(); d.service.WaitForExit(10000);
                    }
                    d.tray.Dispose();
                    File.WriteAllText(Path.Combine(Root,"exit-"+BuildVersion),"closed");
                }
            }""")
        if unit == 'Setup.cs':
            text = text.replace('ProcessStartInfo(Path.Combine(folder,"AgentChat.exe"),args)',
                                'ProcessStartInfo(@"' + str(runner) + '",args)')
            assert str(runner) in text
            text = text.replace('data=File.ReadAllBytes(staged);',
                                'data=File.ReadAllBytes(staged);File.WriteAllBytes(Path.Combine(Root,"downloaded"),data);')
        if unit == 'InstallLayout.cs':
            assert key in text
        (tmp / unit).write_text(text, encoding='utf8')
    flags = [compiler, '/nologo', '/codepage:65001', '/target:exe', '/platform:x64',
             '/win32manifest:' + str(ROOT / 'apps/desktop/app.manifest'), '/r:Microsoft.CSharp.dll',
             '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll']
    setup = hosts / 'Maintenance.exe'
    subprocess.run([*flags, '/out:' + str(setup), tmp / 'Setup.cs', tmp / 'InstallLayout.cs',
                    tmp / 'InstallDialog.cs', CACHE / 'Keys.cs'], check=True, creationflags=HIDDEN)
    subprocess.run([*flags, '/out:' + str(runner), '/r:System.Web.Extensions.dll',
                    *['/r:' + str(d) for d in hosts.glob('*.dll')], tmp / 'Desktop.cs', tmp / 'TrayMenu.cs'],
                   check=True, creationflags=HIDDEN)
    return setup, runner


def wait_until(probe, timeout=20):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            value = probe()
            if value:
                return value
        except (OSError, ConnectionError):
            pass
        time.sleep(.2)
    raise TimeoutError('condition not satisfied: ' + str(probe))


class Service:
    def __init__(self, port):
        self.url = f'http://127.0.0.1:{port}'
        self.token = None
        self.token = self.call('bootstrap')['token']

    def call(self, path, data=None, method=None, raw=False):
        req = urllib.request.Request(self.url + '/v1/' + path, json.dumps(data).encode() if data else None,
                                     {'Content-Type':'application/json', 'Authorization':'Bearer ' + str(self.token)},
                                     method=method)
        with urllib.request.urlopen(req, timeout=5) as response:
            return response.read() if raw else json.load(response)


def snapshot(path, columns=None):
    with sqlite3.connect(path.as_uri()+'?mode=ro', uri=True) as db:
        assert db.execute('pragma integrity_check').fetchone()[0] == 'ok'
        assert not db.execute('pragma foreign_key_check').fetchall()
        if columns is None:
            tables = [r[0] for r in db.execute("select name from sqlite_master where type='table' and name not like 'sqlite_%'")]
            columns = {t: [c[1] for c in db.execute('pragma table_info('+t+')')] for t in tables}
        result = {}
        for table, names in columns.items():
            # Profile refreshes can replace identical rows under new SQLite rowids.
            # Compare every stored value and its multiplicity, including message seq.
            sql = 'select ' + ','.join('"'+n+'"' for n in names) + ' from "'+table+'"'
            result[table] = Counter(db.execute(sql))
    db.close()
    return columns, result

def exercise(tmp, key):
    old_asset, new_asset = release('tags/v'+OLD, OLD), release('latest', NEW)
    old_package = CACHE / 'v022.acupdate'
    if not old_package.is_file():
        old_package = tmp / 'old.acupdate'
        urllib.request.urlretrieve(old_asset['browser_download_url'], old_package)
    assert sha(old_package.read_bytes()) == old_asset['digest']
    runtime = tmp / 'runtime'
    subprocess.run([ROOT / 'dist/windows/AgentChat-Setup.exe','verify',old_package,runtime],
                   check=True, creationflags=HIDDEN)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port = sock.getsockname()[1]
    setup, runner = build_hosts(tmp, key, port, runtime)
    install = tmp / 'LocalApplicationData/AgentChat'
    target = tmp / '自定义 Program Files/Agent Chat'
    env = {k:v for k,v in os.environ.items() if not k.startswith(('AGENT_CHAT_', 'ANTIGRAVITY_'))}
    env.update(AGENT_CHAT_CREDENTIAL_DIR=str(tmp/'private'), TEMP=str(tmp), TMP=str(tmp))
    subprocess.run([setup,'update',old_package,'--quiet','--install-dir',target],
                   env=env, check=True, creationflags=HIDDEN)
    def active():
        slot = Path((install/'active').read_text().strip())
        assert slot.parent == target/'versions'
        return slot
    first = active()
    verify_files(old_package, first, old_asset)
    # The self-cleaner only accepts the registered maintenance path.
    # Keep the unmodified verifier in runtime, use the profile-isolated build for apply.
    shutil.copyfile(setup,first/'Maintenance.exe')
    db = install/'data/agent-chat.sqlite'
    proc = subprocess.Popen([runner,'--tray'], env=env, cwd=first, creationflags=HIDDEN)
    try:
        old = wait_until(lambda:Service(port))
        wait_until(lambda:old.call('updates')['desktop'])
        old_pid = old.call('health')['pid']
        assert old.call('health')['version']==OLD and old.call('updates')['current']==OLD
        print('Running v'+OLD, old_pid, 'port',port, flush=True)
        room = old.call('rooms',dict(name='升级前测试群',mode='live',projectName='跨版本验收',budgetTotal=27))['room']
        room_id = room['id']
        old.call('projects',dict(mode='live',name='空项目'))
        old.call('preferences',dict(keepExample='中文设置 · 0.2.2'),method='PATCH')
        path = 'rooms/'+room_id+'/messages'
        payload = '升级前的附件，测试保留。\n'.encode('utf8')
        old.call(path,dict(mode='post_only',text='文件交接 **升级前**',attachments=[
            dict(name='测试 附件.txt',data=base64.b64encode(payload).decode())]))
        msg = old.call(path)['messages'][0]
        attachment = 'files/'+msg['attachments'][0]['id']
        assert old.call(attachment,raw=True)==payload
        old.call(path,dict(mode='post_only',text='引用原消息',replyToMessageId=msg['id']))
        demo=old.call('rooms?mode=demo')['rooms']
        agents=[m for m in demo[0]['members'] if m.get('bindingId')]
        old.call('rooms/'+demo[0]['id']+'/messages',
                 dict(mode='mention',text='额度验收',responderMemberIds=[agents[0]['memberId']]))
        wait_until(lambda:old.call('desktop',dict(action='status'))['active']==0)
        journal = Path(str(db)+'.history')/room_id
        wait_until(lambda:len((journal/'messages.jsonl').read_bytes().splitlines())==2)
        history = {name:(journal/name).read_bytes() for name in ['messages.jsonl','members.json']}
        messages = old.call(path)['messages']
        assert len(messages)==2
        with sync_playwright() as pw:
            browser=pw.chromium.launch(channel='chrome',headless=True)
            page=browser.new_page(viewport={'width':1440,'height':930})
            page.goto(old.url)
            page.locator('.rail-links button:visible').filter(has_text='设置').click()
            page.locator('.room-item:visible').filter(has_text='检查更新').click()
            pane=page.locator('.update-settings')
            expect(pane).to_contain_text('v'+OLD)
            with page.expect_response(lambda r:r.url.endswith('/v1/updates') and r.request.method=='POST') as check:
                pane.get_by_role('button',name='检查更新').click()
            state=check.value.json()
            assert state['phase']=='idle' and state['relation']=='newer' and state['latest']==NEW, state.get('error')
            assert state['size']==new_asset['size']
            expect(pane).to_contain_text('v'+NEW)
            expect(pane).to_contain_text('项目与群聊管理')
            columns,before=snapshot(db)
            print('Before:', {t:sum(before[t].values()) for t in ['projects','rooms','members','messages','deliveries',
                  'tasks','approvals','conclusions','message_files','preferences']}, flush=True)
            with page.expect_response(lambda r:r.url.endswith('/v1/updates') and r.request.method=='POST') as result:
                pane.get_by_role('button',name='一键更新并重启').click()
            assert result.value.status==202 and result.value.json()['phase']=='queued'
            print('Public Latest -> v'+NEW, 'one-click request accepted',flush=True)
            phase=''
            start=time.monotonic()
            while proc.poll() is None and time.monotonic()-start<240:
                try:
                    s=old.call('updates')
                    if s['phase']!=phase:
                        phase=s['phase']
                        print(phase,flush=True)
                    if phase=='failed':
                        raise RuntimeError(s['error'])
                except OSError:
                    pass
                time.sleep(.3)
            assert proc.wait(timeout=10)==0
            boot=install/('boot-'+NEW)
            wait_until(boot.exists,45)
            assert boot.read_text().endswith('|--tray')
            new=wait_until(lambda:Service(port))
            wait_until(lambda:new.call('updates')['desktop'])
            assert new.call('health')['version']==NEW and new.call('health')['pid']!=old_pid
            print('Relaunched v'+NEW, new.call('health')['pid'], 'elapsed %.2fs'%(time.monotonic()-start), flush=True)
            current=active()
            assert current!=first
            verify_files(install/'downloaded',current,new_asset)
            subprocess.run([runtime/'Maintenance.exe','verify-release',install/'downloaded',NEW,new_asset['digest'][7:]],
                           check=True,creationflags=HIDDEN,env=env)
            old_version,backup=(install/'previous').read_text().splitlines()
            assert old_version==OLD and Path(backup).parent==db.parent
            for label,file in [('backup',Path(backup)),('after',db)]:
                _,rows=snapshot(file,columns)
                changed=[t for t in before if before[t]!=rows[t]]
                assert not changed,(label,changed)
                print(label, len(before),'tables match, integrity + foreign keys OK',flush=True)
            assert new.call(path)['messages']==messages
            assert new.call(attachment,raw=True)==payload
            assert all((journal/name).read_bytes()==raw for name,raw in history.items())
            assert new.call('preferences')['preferences']['keepExample']=='中文设置 · 0.2.2'
            assert new.call('rooms?mode=live')['pinnedProjects']==[]
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER,key) as k:
                assert winreg.QueryValueEx(k,'DisplayVersion')[0]==NEW
                assert Path(winreg.QueryValueEx(k,'InstallLocation')[0])==target
            wait_until(lambda:not first.exists())
            assert list((target/'versions').iterdir())==[current]
            assert not list((install/'updates').glob('*.acupdate'))
            page.close()
            post=browser.new_page()
            post.goto(new.url)
            expect(post.locator('.room-overview h1')).to_have_text('升级前测试群')
            expect(post.locator('.media-item')).to_contain_text('测试 附件.txt')
            post.get_by_title('项目「跨版本验收」更多操作').click()
            post.locator('.entry-menu').get_by_role('button',name='置顶',exact=True).click()
            expect(post.locator('.project-row .pin-mark')).to_be_visible()
            assert new.call('rooms?mode=live')['pinnedProjects']==['跨版本验收']
            new.call(path,dict(mode='post_only',text='升级后继续聊天'))
            expect(post.locator('.msg-text').last).to_contain_text('升级后继续聊天')
            assert new.call(path)['latestSeq']==3
            browser.close()
            print('History, members, attachment, preferences, cleanup, pinning and new messages OK',flush=True)
    finally:
        (install/'stop').touch()
        try:
            proc.wait(timeout=12)
        except subprocess.TimeoutExpired:
            proc.terminate()
            proc.wait(timeout=10)
        for version in (OLD,NEW):
            if (install/('boot-'+version)).exists():
                wait_until((install/('exit-'+version)).exists)
        for log in tmp.glob('AgentChat-*-error.txt'):
            print(log.read_text(encoding='utf8')[:800])


if __name__=='__main__':
    with tempfile.TemporaryDirectory(prefix='ac-live-') as folder:
        tmp=Path(folder)
        key=r'Software\Microsoft\Windows\CurrentVersion\Uninstall\AgentChat-Test-'+tmp.name
        try:
            exercise(tmp,key)
        finally:
            try:
                winreg.DeleteKey(winreg.HKEY_CURRENT_USER,key)
            except FileNotFoundError:
                pass
