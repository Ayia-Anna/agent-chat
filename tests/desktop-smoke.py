"""Verify the local installer without changing the desktop or installing an application."""
import os, tempfile, subprocess, pathlib, json, sqlite3, urllib.request, re, hashlib, time, winreg, atexit, struct
root=pathlib.Path(__file__).resolve().parents[1]
dist=root/'dist/windows'
hidden=subprocess.CREATE_NO_WINDOW
def run(args,**kw):
    return subprocess.run(args,creationflags=hidden,timeout=55,**kw)
with tempfile.TemporaryDirectory() as folder:
    tmp=pathlib.Path(folder)
    test_key=r'Software\Microsoft\Windows\CurrentVersion\Uninstall\AgentChat-Test-'+tmp.name
    protocol=r'Software\Classes\agent-chat-test-'+tmp.name
    @atexit.register
    def remove_test_key():
        for suffix in [r'\shell\open\command',r'\shell\open',r'\shell',r'\DefaultIcon','']:
            try:winreg.DeleteKey(winreg.HKEY_CURRENT_USER,protocol+suffix)
            except FileNotFoundError:pass
        try:winreg.DeleteKey(winreg.HKEY_CURRENT_USER,test_key)
        except FileNotFoundError:pass
    package=dist/'AgentChat.acupdate'
    app=tmp/'app'
    def verify(file,dest):
        return run([dist/'AgentChat-Setup.exe','verify',file,dest]).returncode
    assert verify(package,app)==0
    ico=(root/'.agent-chat-data/build/AgentChat.ico').read_bytes()
    sizes=set()
    images=[exe.read_bytes() for exe in [dist/'AgentChat-Setup.exe',app/'Maintenance.exe',app/'AgentChat.exe']]
    for index in range(struct.unpack_from('<H',ico,4)[0]):
        width,height,_,_,_,depth,size,offset=struct.unpack_from('<4B2H2I',ico,6+index*16)
        assert width==height and depth==32 and size>0
        sizes.add(width or 256)
        assert all(ico[offset:offset+size] in exe for exe in images)
    assert {16,20,24,32,40,48,64,96,128,256}==sizes
    assert all(b'PerMonitorV2' in exe for exe in images)
    assert (app/'AgentChat.exe.config').read_bytes()==(root/'apps/desktop/AgentChat.exe.config').read_bytes()
    del images
    version=(app/'VERSION').read_text().strip()
    assert version==json.loads((root/'package.json').read_text(encoding='utf8'))['version']
    digest=hashlib.sha256(package.read_bytes()).hexdigest()
    def release_check(target,sha):
        return run([app/'Maintenance.exe','verify-release',package,target,sha]).returncode
    assert release_check(version,digest)==0
    assert release_check('99.99.99',digest)!=0 and release_check(version,'0'*64)!=0
    assert (app/'AgentChat-LICENSE.txt').read_bytes()==(root/'LICENSE').read_bytes()
    # Inspect the actual compiled shell without constructing a Form or touching the desktop.
    script=r"""
    $ErrorActionPreference='Stop'
    $asm=[Reflection.Assembly]::LoadFrom($env:AC_TEST_EXE)
    $method=$asm.GetType('Desktop').GetMethod('IsWorkbench',[Reflection.BindingFlags]'NonPublic,Static')
    $base='http://127.0.0.1:43120'
    foreach($suffix in @('/','/?tab=chat','/#read','/?mode=demo#work')){
      if(!$method.Invoke($null,@($base,($base+$suffix)))){throw 'Expected navigation'}
    }
    foreach($url in @('http://127.0.0.1:43121/','http://localhost:43120/','http://127.0.0.1:43120/v1/files/a','https://127.0.0.1:43120/')){
      if($method.Invoke($null,@($base,$url))){throw 'Unexpected navigation'}
    }
    """
    run(['powershell.exe','-NoProfile','-NonInteractive','-Command',script],env=dict(os.environ,AC_TEST_EXE=str(app/'AgentChat.exe')),check=True)
    fake=tmp/'invalid.acupdate' 
    data=bytearray(package.read_bytes())
    data[-1]^=1
    fake.write_bytes(data)
    assert verify(fake,tmp/'bad')!=0 and not (tmp/'bad').exists()
    db=tmp/'test.sqlite'
    env=dict(os.environ,AGENT_CHAT_DESKTOP='1',AGENT_CHAT_DB=str(db),AGENT_CHAT_PORT='0',AGENT_CHAT_CREDENTIAL_DIR=str(tmp/'private'))
    cmd=[app/'node.exe',app/'packages/server/src/cli.mjs']
    assert (app/'packages/server/src/credentials.ts').is_file()
    assert (app/'plugins/install-antigravity.mjs').is_file()
    for i in range(2):
        cmd[1]=app/('packages/server/src/cli.mjs' if i==0 else 'packages/server/src/cli.ts')
        proc=subprocess.Popen(cmd+['server'],creationflags=hidden,cwd=app,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE)
        try:
            line=proc.stdout.readline().decode()
            url=re.search(r'http://127\.0\.0\.1:\d+',line)[0]
            def read(route):
                with urllib.request.urlopen(url+route,timeout=4) as f:
                    return f.read()
            assert b'Agent Chat' in read('/')
            assert json.loads(read('/v1/health'))['pid']==proc.pid
            token=json.loads(read('/v1/bootstrap'))['token']
            req=urllib.request.Request(url+'/v1/desktop',b'{"action":"status"}',{'Authorization':'Bearer '+token,'Content-Type':'application/json'})
            assert 'approvals' in json.load(urllib.request.urlopen(req,timeout=4))
        finally:
            proc.stdin.close()
            try:proc.wait(timeout=10)
            except subprocess.TimeoutExpired:proc.kill();proc.wait();raise
        assert proc.returncode==0
        snapshot=tmp/('backup%d.sqlite'%i)
        run(cmd+['backup',snapshot],env=env,check=True)
        run(cmd+['check-migration'],env=dict(env,AGENT_CHAT_DB=str(snapshot)),check=True)
        con=sqlite3.connect(snapshot)
        assert con.execute('pragma integrity_check').fetchone()[0]=='ok'
        con.close()
    # Compile the same shell and maintenance logic against disposable Windows folders.
    # Do not create a visible window, tray icon, dialog or real shortcut.
    csc=pathlib.Path(os.environ['WINDIR'])/'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    def compile_test(src,body,extra):
        more=['InstallLayout.cs','InstallDialog.cs'] if src=='Setup.cs' else ['TrayMenu.cs','ProjectFolderPicker.cs']
        more.append('RoomLinks.cs')
        inputs=[]
        for unit in [src,*more]:
            text=(root/'apps/desktop'/unit).read_text(encoding='utf8')
            for name in ['LocalApplicationData','Programs','Startup','Windows']:
                folder=tmp/name
                folder.mkdir(exist_ok=True)
                text=text.replace('Environment.GetFolderPath(Environment.SpecialFolder.'+name+')','@"'+str(folder)+'"')
            assert 'GetFolderPath' not in text
            text=text.replace('Local\\AgentChat.Desktop','Local\\AgentChat.Test.'+tmp.name)
            text=text.replace(r'Uninstall\AgentChat',r'Uninstall\AgentChat-Test-'+tmp.name)
            text=text.replace(r'Software\Classes\agent-chat',protocol)
            text=text.replace(r'Local\AgentChat.OpenRoom',r'Local\AgentChat.OpenRoom-'+tmp.name)
            path=tmp/unit
            path.write_text(body(text) if unit==src else text,encoding='utf8')
            inputs.append(path)
        out=app/(src+'.exe')
        run([csc,'/nologo','/codepage:65001','/target:exe','/win32manifest:'+str(root/'apps/desktop/app.manifest'),'/r:Microsoft.CSharp.dll','/r:System.IO.Compression.dll','/r:System.IO.Compression.FileSystem.dll','/out:'+str(out),*inputs,*extra],check=True)
        if src=='Desktop.cs':
            pathlib.Path(str(out)+'.config').write_bytes((app/'AgentChat.exe.config').read_bytes())
        return out
    def shell(text):
        text=text.replace('tray.Visible=true','tray.Visible=false')
        # Capture the desktop sound and balloon calls without disturbing the user.
        text=text.replace('System.Media.SystemSounds.Asterisk.Play();','soundCount++;')
        text=text.replace('tray.ShowBalloonTip(', 'CaptureBalloon(')
        # The isolated release fixture replaces only the network transport.
        text=text.replace('DownloadUpdate(address,file);',r'''
            if(address.Host!="github.com" || !address.AbsolutePath.EndsWith("/v"+version+"/AgentChat.acupdate"))
                throw new Exception("unexpected asset URL");
            using(var input=File.OpenRead(Environment.GetEnvironmentVariable("AC_TEST_PACKAGE")))
                StageUpdate(input,file,128*1024*1024);''')
        return text[:text.index('    [STAThread]')]+r"""
    [DllImport("user32.dll")] static extern int GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetWindowDpiAwarenessContext(IntPtr window);
    [DllImport("user32.dll")] static extern bool AreDpiAwarenessContextsEqual(IntPtr a,IntPtr b);
    int soundCount;
    string balloon;
    void CaptureBalloon(int ms,string title,string body,ToolTipIcon icon){balloon=title+" "+body;}
    static void Pump(Task task){
        var wait=Stopwatch.StartNew();
        while(!task.IsCompleted){
            if(wait.Elapsed.TotalSeconds>15)throw new Exception("WebView DPI probe timed out");
            Application.DoEvents();Thread.Sleep(10);
        }
        task.GetAwaiter().GetResult();
    }
    void CheckDpi(){
        var dpi=GetDpiForWindow(Handle);
        File.WriteAllText(Path.Combine(Root,"dpi-report"),"Windows DPI="+dpi+" WinForms DPI="+DeviceDpi+
            " awareness="+GetWindowDpiAwarenessContext(Handle)+" visible="+Visible);
        if(!AreDpiAwarenessContextsEqual(GetWindowDpiAwarenessContext(Handle),new IntPtr(-4))||
           DeviceDpi!=dpi||Visible)throw new Exception("expected a hidden PerMonitorV2 window");
        var env=CoreWebView2Environment.CreateAsync(null,Path.Combine(Root,"DpiTest"));
        Pump(env);
        Pump(browser.EnsureCoreWebView2Async(env.Result));
        var ready=new TaskCompletionSource<bool>();
        browser.CoreWebView2.NavigationCompleted+=(s,e)=>ready.TrySetResult(e.IsSuccess);
        browser.CoreWebView2.NavigateToString("<!doctype html><p>Agent Chat 清晰度</p>");
        Pump(ready.Task);
        var metrics=browser.CoreWebView2.ExecuteScriptAsync("[devicePixelRatio,innerWidth]");
        Pump(metrics);
        var values=json.Deserialize<double[]>(metrics.Result);
        string report="DPI="+dpi+" window="+Width+"x"+Height+" WebView="+browser.Width+" CSS="+metrics.Result;
        File.WriteAllText(Path.Combine(Root,"dpi-report"),report);
        int maxWidth=Screen.FromControl(this).WorkingArea.Width;
        if(Visible||!ready.Task.Result||Math.Abs(values[0]-dpi/96.0)>0.02||
            Math.Abs(values[0]*values[1]-browser.Width)>2||Math.Abs(Width-Math.Min(maxWidth,Pixels(1450)))>2)
            throw new Exception(report);
    }
    [STAThread] static void Main(){
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using(var d=new Desktop()){
            d.timer.Stop();
            string link="agent-chat://room/live/room_0123456789ab";
            d.OpenRoom(RoomLinks.Argument(new[]{"app","--open-room",link}));
            if(d.pendingTarget==null||!d.pendingTarget.Contains("room_0123456789ab")||
               RoomLinks.Argument(new[]{"app","--open-room",link,"--tray"})!=null||
               RoomLinks.Target(link+"?extra")!=null||RoomLinks.Target(link+"/../file")!=null)
                throw new Exception("cold activation");
            d.pendingTarget=null;
            using(var first=RoomLinks.Channel())
            using(var other=RoomLinks.Channel()){
                RoomLinks.Send(other,"agent-chat://room/demo/room_demo_mat");
                d.OpenRoom(RoomLinks.Take(first));
                if(!d.pendingTarget.Contains("room_demo_mat")||RoomLinks.Target(RoomLinks.Take(first))!=null)
                    throw new Exception("running activation");
            }
            d.pendingTarget=null;
            Console.WriteLine("Room link activation and validation OK");
            d.MessageAlert(null);
            d.MessageAlert(json.DeserializeObject(@"{""total"":1,""mentions"":0,""latest"":null}"));
            if(d.soundCount!=1||d.balloon!=null)throw new Exception("ordinary alert");
            d.MessageAlert(json.DeserializeObject(@"{""total"":3,""mentions"":2,""latest"":{
              ""roomId"":""room1"",""messageId"":""msg1"",""seq"":28,""sender"":""氖基米"",""room"":""对齐需求""}}"));
            if(d.soundCount!=2||!d.balloon.Contains("氖基米")||!d.balloon.Contains("对齐需求")||
               !d.balloon.Contains("28")||!d.mentionTarget.Contains("msg1"))throw new Exception("mention alert");
            d.MessageAlert(json.DeserializeObject(@"{""total"":1,""mentions"":0,""latest"":{
              ""roomId"":""room2"",""messageId"":""msg2"",""seq"":29,""sender"":""测试成员"",""room"":""待回答"",""interactionKind"":""question""}}"));
            if(d.soundCount!=3||!d.balloon.Contains("等待你回答")||!d.balloon.Contains("29")||
               !d.mentionTarget.Contains("msg2"))throw new Exception("question alert");
            d.Notice("tray");
            if(d.mentionTarget!=null)throw new Exception("stale mention");
            Console.WriteLine("Desktop sound, mention balloon and navigation target OK");
            if(Environment.GetEnvironmentVariable("AC_UPDATE_TEST")=="1"){
                var start=new ProcessStartInfo(Path.Combine(Bin,"node.exe"),"--import ./release.mjs packages/server/src/cli.mjs server"){
                    WorkingDirectory=Bin,UseShellExecute=false,CreateNoWindow=true,RedirectStandardInput=true,RedirectStandardOutput=true
                };
                start.EnvironmentVariables["AGENT_CHAT_DESKTOP_UPDATE_KEY"]=d.updateKey;
                using(d.service=Process.Start(start)){
                    try{
                        var line=d.service.StandardOutput.ReadLine();
                        d.Url=line.Substring(line.IndexOf("http://127.0.0.1:"));
                        File.WriteAllText(Path.Combine(Root,"test-url"),d.Url);
                        var limit=Stopwatch.StartNew();
                        while(!d.closing && limit.Elapsed.TotalSeconds<45){
                            var tick=d.Check();
                            while(!tick.IsCompleted){Application.DoEvents();Thread.Sleep(10);}
                            tick.GetAwaiter().GetResult();
                            Thread.Sleep(100);
                        }
                        if(!d.closing)throw new Exception("automatic update timeout");
                    }finally{
                        if(!d.service.HasExited)d.service.StandardInput.Close();
                        if(!d.service.WaitForExit(8000))throw new Exception("service did not drain");
                    }
                }
                return;
            }
            d.SetFrame(true);
            if(d.Visible || d.Padding.Top!=d.Pixels(4))throw new Exception("frame");
            try{d.CheckDpi();}catch(Exception e){
                File.AppendAllText(Path.Combine(Root,"dpi-report"),"\n"+e);
                Environment.ExitCode=1;return;
            }
            d.SetFrame(false);
            if(d.Padding.Top!=0)throw new Exception("reset");
            var items=d.tray.ContextMenuStrip.Items.OfType<ToolStripMenuItem>();
            var menu=d.tray.ContextMenuStrip;
            if(!(menu is TrayMenu)||menu.BackColor.R!=33||items.Count()!=7)throw new Exception("menu style");
            d.activity.Text="投递 0 · 审批 0";
            menu.PerformLayout();
            using(var image=new System.Drawing.Bitmap(menu.Width,menu.Height)){
                menu.DrawToBitmap(image,menu.ClientRectangle);
                if(image.Width<220||image.Height<220)throw new Exception("menu layout");
                string preview=Environment.GetEnvironmentVariable("AC_TRAY_PREVIEW");
                if(preview!=null)image.Save(preview,System.Drawing.Imaging.ImageFormat.Png);
            }
            if(!items.Any(i=>i.Text=="从网址更新…"))throw new Exception("menu");
            var startup=items.Single(i=>i.Text=="登录时启动");
            startup.PerformClick();if(!startup.Checked)throw new Exception("startup");
            startup.PerformClick();if(startup.Checked)throw new Exception("disable");
            string shortcut=Path.Combine(Environment.GetEnvironmentVariable("AC_TEST_PROGRAMS"),"Agent Chat.lnk");
            File.Move(shortcut,shortcut+".save");
            try{
                startup.PerformClick();if(startup.Checked)throw new Exception("missing link");
            }finally{File.Move(shortcut+".save",shortcut);}
            var initial=UpdateAddress("https://example.invalid/latest.acupdate");
            if(UpdateRedirect(initial,"https://assets.invalid/blob?token=dummy",2).Host!="assets.invalid")throw new Exception("cdn");
            if(UpdateRedirect(initial,"/blob",0).AbsolutePath!="/blob")throw new Exception("relative");
            foreach(var location in new[]{"http://assets.invalid/blob","https://a:b@example.invalid/","file:///tmp/update",""}){
                try{UpdateRedirect(initial,location,1);throw new Exception("bad redirect");}catch(IOException){}
            }
            try{UpdateRedirect(initial,"/loop",3);throw new Exception("loop");}catch(IOException){}
            string package=Environment.GetEnvironmentVariable("AC_TEST_PACKAGE");
            using(var input=File.OpenRead(package))StageUpdate(input,Path.Combine(Root,"valid.test"),128*1024*1024);
            foreach(string test in new[]{"bad","oversize"}){
                try{
                    using(var input=File.OpenRead(Environment.GetEnvironmentVariable("AC_TEST_FAKE")))
                        StageUpdate(input,Path.Combine(Root,test+".test"),test=="bad"?128*1024*1024:1024);
                    throw new Exception("invalid package accepted");
                }catch(IOException){}catch(InvalidDataException){}
            }
            foreach(var value in new[]{"http://example.invalid/app.acupdate","https://example.invalid/app.exe","file:///C:/app.acupdate"}){
                try{UpdateAddress(value);throw new Exception("bad URL");}catch(ArgumentException){}
            }
            d.tray.Dispose();
        }
    }
"""+text[text.index('    void Reveal()'):]
    def maintenance(text):
        text=text.replace('Process.Start(new ProcessStartInfo(Path.Combine(folder,"AgentChat.exe"),args){WorkingDirectory=folder,UseShellExecute=false});',
                          'File.WriteAllText(Path.Combine(Root,"restart-test"),folder+"|"+args);')
        # Hold the installer between the snapshot and the migration probe.
        # This makes the service outage deterministic without slowing normal updates.
        text=text.replace('Backup(rollback?current:bin,snapshot,rollback);',r"""
            Backup(rollback?current:bin,snapshot,rollback);
            if(!rollback && Environment.GetEnvironmentVariable("AC_UPDATE_TEST")=="1"){
                File.WriteAllText(Path.Combine(Root,"backup-ready"),snapshot);
                var timer=Stopwatch.StartNew();
                while(!File.Exists(Path.Combine(Root,"continue-update"))){
                    if(timer.Elapsed.TotalSeconds>25)throw new Exception("update test timed out");
                    Thread.Sleep(50);
                }
            }""")
        assert 'restart-test' in text and 'backup-ready' in text
        return text
    setup=compile_test('Setup.cs',maintenance,[root/'.agent-chat-data/build/Keys.cs'])
    desktop=compile_test('Desktop.cs',shell,['/r:System.Web.Extensions.dll',*['/r:'+str(x) for x in app.glob('Microsoft.Web.WebView2.*.dll')]])
    install=tmp/'LocalApplicationData/AgentChat'
    target=tmp/'自定义 Program Files'/'Agent Chat'
    collision=tmp/'occupied'
    collision.mkdir()
    (collision/'keep').write_text('safe')
    assert run([setup,'update',package,'--quiet','--install-dir',collision]).returncode!=0
    assert (collision/'keep').read_text()=='safe' and not (install/'active').exists()
    run([setup,'update',package,'--quiet','--install-dir',target],check=True)
    first=(install/'active').read_text()
    assert pathlib.Path(first).parent==target/'versions'
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER,test_key) as key:
        assert winreg.QueryValueEx(key,'InstallLocation')[0]==str(target)
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER,protocol+r'\shell\open\command') as key:
        assert winreg.QueryValueEx(key,'')[0]=='"'+str(pathlib.Path(first)/'AgentChat.exe')+'" --open-room "%1"'
    assert run([setup,'update',fake,'--quiet']).returncode!=0
    assert (install/'active').read_text()==first and len(list((target/'versions').iterdir()))==1
    probe=run([desktop],env=dict(os.environ,AC_TEST_PROGRAMS=str(tmp/'Programs'),AC_TEST_PACKAGE=str(package),AC_TEST_FAKE=str(fake)))
    if (install/'dpi-report').exists():print((install/'dpi-report').read_text())
    probe.check_returncode()
    (install/'data').mkdir(exist_ok=True)
    data=install/'data/agent-chat.sqlite'
    import shutil
    shutil.copyfile(snapshot,data)
    run([app/'node.exe',root/'tests/update-fixture.mjs',data.parent],env=env,check=True)
    def rows(sql):
        con=sqlite3.connect(data)
        try:return con.execute(sql).fetchall()
        finally:con.close()
    def wait_for(check):
        for _ in range(180):
            if check():return
            time.sleep(.1)
        raise AssertionError(rows("SELECT state,error_text FROM deliveries JOIN rooms ON rooms.id=deliveries.room_id WHERE rooms.mode='live'"))
    # Start the old slot with a lower version. Leave the signed new package intact.
    old=pathlib.Path(first)
    (old/'VERSION').write_text('0.1.0')
    server=old/'packages/server/src/cli.mjs'
    server_source=server.read_text(encoding='utf8')
    assert 'var currentVersion = package_default.version;' in server_source
    server.write_text(server_source.replace('var currentVersion = package_default.version;',
                                            'var currentVersion = "0.1.0";'),encoding='utf8')
    shutil.copyfile(setup,old/'Maintenance.exe')
    shutil.copyfile(desktop,old/'TestShell.exe')
    with (old/'.agent-chat-files').open('a') as f:
        f.write('\nTestShell.exe\nrelease.mjs')
    meta=dict(tag_name='v'+version,body='Trial update',prerelease=False,draft=False,assets=[
        dict(name='AgentChat.acupdate',state='uploaded',size=package.stat().st_size,digest='sha256:'+digest,
             browser_download_url='https://github.com/Ayia-Anna/agent-chat/releases/download/v'+version+'/AgentChat.acupdate')])
    (old/'release.mjs').write_text("""
      globalThis.fetch=async url=>{
        if(url!=='https://api.github.com/repos/Ayia-Anna/agent-chat/releases/latest')throw Error('unexpected URL');
        return Response.json("""+json.dumps(meta)+""");
      };
    """)
    env.update(AC_UPDATE_TEST='1',AC_TEST_PACKAGE=str(package),AGENT_CHAT_DB=str(data))
    with subprocess.Popen([old/'TestShell.exe'],env=env,creationflags=hidden) as proc:
        for _ in range(150):
            if (install/'test-url').exists():break
            time.sleep(.1)
        url=(install/'test-url').read_text()
        token=json.loads(read('/v1/bootstrap'))['token']
        def update_action(body=None):
            req=urllib.request.Request(url+'/v1/updates',json.dumps(body).encode() if body else None,
                {'Authorization':'Bearer '+token,'Content-Type':'application/json'})
            return json.load(urllib.request.urlopen(req,timeout=5))
        for _ in range(60):
            status=update_action()
            if status['desktop'] and status.get('latest')==version: break
            time.sleep(.1)
        assert status['desktop'] and status.get('relation')=='newer' and status['phase']=='idle',status
        wait_for(lambda:rows("SELECT count(*) FROM turn_jobs WHERE response IS NULL")==[(2,)] and
                 all((data.parent/(key+'.calls')).exists() for key in ('during','after')))
        assert rows("SELECT status FROM approvals WHERE id='upgrade-approval'")==[('pending',)]
        if os.environ.get('AC_TEST_HEADLESS_UPDATES')=='1':
            from playwright.sync_api import sync_playwright,expect
            with sync_playwright() as pw:
                browser=pw.chromium.launch(channel="chrome",headless=True)
                page=browser.new_page(viewport={"width":1280,"height":850})
                page.route('**/v1/connectors?*',lambda route:route.fulfill(json=dict(connectors=[])))
                page.goto(url)
                page.get_by_role('button',name='查看新版本 v'+version).click()
                pane=page.locator('.update-settings')
                expect(pane).to_contain_text('v0.1.0')
                expect(pane).to_contain_text("Trial update")
                expect(pane).to_contain_text('v'+version)
                with page.expect_response(lambda r:r.url.endswith('/v1/updates') and r.request.method=='POST') as result:
                    pane.get_by_role('button',name="一键更新并重启").click()
                assert result.value.status==202
                browser.close()
        else:
            assert status['desktop'] and status['relation']=='newer' and status['latest']==version,status
            assert update_action(dict(action='install',version=version))['phase']=='queued'
        assert proc.wait(timeout=30)==0
    wait_for(lambda:(install/'backup-ready').exists())
    # No service is listening. Finish one ACP job and send one real stdio
    # MCP reply through the packaged hook, after the backup has been taken.
    try:
        (data.parent/'during.finish').touch()
        wait_for(lambda:rows('SELECT count(*) FROM turn_jobs WHERE response IS NOT NULL')==[(1,)])
        args=json.loads((data.parent/'args.json').read_text())
        port=url.rstrip('/').rsplit(':',1)[1]
        env.update(AGENT_CHAT_PORT=port)
        hook=dict(conversationId='bridge',rootConversationId='bridge',
                  toolCall=dict(name='mcp_agent_chat_room_reply',args=args))
        run([old/'node.exe',old/'plugins/antigravity-agent-chat/hooks/correlate-hook.mjs','pre-tool'],
            input=json.dumps(hook).encode(),stdout=subprocess.PIPE,env=env,check=True)
        msg=dict(jsonrpc='2.0',id=1,method='tools/call',params=dict(name='room_reply',arguments=args))
        mcp=run([old/'node.exe',server,'mcp'],input=(json.dumps(msg)+'\n').encode(),env=env,stdout=subprocess.PIPE,check=True)
        assert json.loads(json.loads(mcp.stdout)['result']['content'][0]['text'])['queued']
    finally:
        (install/'continue-update').touch()
    for _ in range(300):
        if (install/'restart-test').exists(): break
        time.sleep(.1)
    assert (install/'restart-test').read_text().strip()==(install/'active').read_text()+'|--tray'
    assert not list((install/'updates').glob('*.acupdate'))
    assert (install/'active').read_text()!=first
    upgraded=pathlib.Path((install/'active').read_text())
    assert (upgraded/'VERSION').read_text().strip()==version
    assert (upgraded/'AgentChat.exe').read_bytes()==(app/'AgentChat.exe').read_bytes()
    # A worker is still running from the previous slot. Its runtime must
    # survive cleanup. Launch the new service against the live database.
    assert (old/'node.exe').exists() and server.exists()
    with subprocess.Popen([upgraded/'node.exe',upgraded/'packages/server/src/cli.mjs','server'],
                          env=env,cwd=upgraded,creationflags=hidden,stdin=subprocess.PIPE,stdout=subprocess.PIPE) as proc:
        try:
            assert b'Listening' in proc.stdout.readline()
            assert rows("SELECT name,state FROM rooms r JOIN deliveries d ON d.room_id=r.id WHERE r.mode='live' ORDER BY name")==[
                ('after','running'),('bridge','published'),('during','published')]
            (data.parent/'after.finish').touch()
            wait_for(lambda:rows('SELECT count(*) FROM turn_jobs')==[(0,)])
            assert rows("""SELECT r.name,d.attempt_count,r.budget_remaining,m.text FROM rooms r
                JOIN deliveries d ON d.room_id=r.id JOIN messages m ON m.source_delivery_id=d.id
                WHERE r.mode='live' ORDER BY r.name""")==[(key,1,5,'done '+key) for key in ('after','bridge','during')]
            assert rows("SELECT status FROM approvals WHERE id='upgrade-approval'")==[('pending',)]
            assert all((data.parent/(key+'.calls')).read_text()=='1' for key in ('during','after'))
            print('Update with pending approval, offline MCP and ACP replies, and surviving worker OK')
        finally:
            proc.stdin.close()
            assert proc.wait(timeout=10)==0
    assert pathlib.Path((install/'previous').read_text().splitlines()[1]).is_file()
    with sqlite3.connect(data) as change:
        change.execute('create table post_update (id int)')
    change.close()
    assert run([setup,'rollback',package,'--quiet']).returncode!=0
    # No published previous release is necessary for this fixture. Use the signed
    # current archive as the rollback payload, keeping the real pre-update snapshot.
    (install/'previous').write_text(version+'\n'+(install/'previous').read_text().splitlines()[1],encoding='utf8')
    run([setup,'rollback',package,'--quiet'],check=True)
    assert (install/'active').read_text()!=str(upgraded) and not upgraded.exists() and not old.exists()
    connection=sqlite3.connect(data)
    assert not connection.execute("select 1 from sqlite_master where name='post_update'").fetchone()
    connection.close()
    user_file=target/'keep.txt'
    user_file.write_text('untouched')
    orphan=target/'versions/abcabccc-aaaa-4abc-89ab-0123456789ab'
    orphan.mkdir()
    (orphan/'keep.txt').write_text('unmanaged')
    run([setup,'uninstall','--quiet'],check=True)
    assert user_file.read_text()=='untouched' and list((target/'versions').iterdir())==[orphan]
    assert (orphan/'keep.txt').read_text()=='unmanaged'
    try:winreg.OpenKey(winreg.HKEY_CURRENT_USER,test_key)
    except FileNotFoundError:pass
    else:raise AssertionError('uninstall key still registered')
    try:winreg.OpenKey(winreg.HKEY_CURRENT_USER,protocol)
    except FileNotFoundError:pass
    else:raise AssertionError('deep link still registered')
    assert data.exists() and not (install/'active').exists() and not pathlib.Path(first).exists()
    assert not list((tmp/'Programs').glob('*.lnk'))
print('Desktop bundle, hidden frame, tray, update, rollback, uninstall, service and snapshots OK')
