"""Verify the local installer without changing the desktop or installing an application."""
import os, tempfile, subprocess, pathlib, json, sqlite3, urllib.request, re
root=pathlib.Path(__file__).resolve().parents[1]
dist=root/'dist/windows'
hidden=subprocess.CREATE_NO_WINDOW
def run(args,**kw):
    return subprocess.run(args,creationflags=hidden,timeout=55,**kw)
with tempfile.TemporaryDirectory() as folder:
    tmp=pathlib.Path(folder)
    package=dist/'AgentChat.acupdate'
    app=tmp/'app'
    def verify(file,dest):
        return run([dist/'AgentChat-Setup.exe','verify',file,dest]).returncode
    assert verify(package,app)==0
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
        text=(root/'apps/desktop'/src).read_text(encoding='utf8')
        for name in ['LocalApplicationData','Programs','Startup']:
            folder=tmp/name
            folder.mkdir(exist_ok=True)
            text=text.replace('Environment.GetFolderPath(Environment.SpecialFolder.'+name+')','@"'+str(folder)+'"')
        assert 'GetFolderPath' not in text
        text=text.replace('Local\\AgentChat.Desktop','Local\\AgentChat.Test.'+tmp.name)
        path=tmp/src
        path.write_text(body(text),encoding='utf8')
        out=app/(src+'.exe')
        run([csc,'/nologo','/codepage:65001','/target:exe','/r:Microsoft.CSharp.dll','/r:System.IO.Compression.dll','/r:System.IO.Compression.FileSystem.dll','/out:'+str(out),path,*extra],check=True)
        return out
    def shell(text):
        text=text.replace('tray.Visible=true','tray.Visible=false')
        return text[:text.index('    [STAThread]')]+r"""
    [STAThread] static void Main(){
        using(var d=new Desktop()){
            d.timer.Stop();
            d.SetFrame(true);
            if(d.Visible || d.Padding.Top!=4)throw new Exception("frame");
            d.SetFrame(false);
            if(d.Padding.Top!=0)throw new Exception("reset");
            var items=d.tray.ContextMenuStrip.Items.OfType<ToolStripMenuItem>();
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
                }catch(IOException){}
            }
            foreach(var value in new[]{"http://example.invalid/app.acupdate","https://example.invalid/app.exe","file:///C:/app.acupdate"}){
                try{UpdateAddress(value);throw new Exception("bad URL");}catch(ArgumentException){}
            }
            d.tray.Dispose();
        }
    }
"""+text[text.index('    void Reveal()'):]
    def maintenance(text):
        text=text.replace('bool quiet=args.Length==1&&args[0]=="--quiet";','bool quiet=true;')
        text=re.sub(r'static bool Confirm.*','static bool Confirm(string s){return true;}',text)
        text=re.sub(r'var choice=MessageBox.Show.*','var choice=args[1]=="rollback"?DialogResult.No:DialogResult.Cancel;',text)
        assert 'bool quiet=true;' in text and 'var choice=args' in text
        return text
    setup=compile_test('Setup.cs',maintenance,[root/'.agent-chat-data/build/Keys.cs'])
    desktop=compile_test('Desktop.cs',shell,['/r:System.Web.Extensions.dll',*['/r:'+str(x) for x in app.glob('Microsoft.Web.WebView2.*.dll')]])
    install=tmp/'LocalApplicationData/AgentChat'
    run([setup,'update',package],check=True)
    first=(install/'active').read_text()
    run([desktop],check=True,env=dict(os.environ,AC_TEST_PROGRAMS=str(tmp/'Programs'),AC_TEST_PACKAGE=str(package),AC_TEST_FAKE=str(fake)))
    (install/'data').mkdir(exist_ok=True)
    data=install/'data/agent-chat.sqlite'
    import shutil
    shutil.copyfile(snapshot,data)
    run([setup,'update',package],check=True)
    assert (install/'active').read_text()!=first
    with sqlite3.connect(data) as change:
        change.execute('create table post_update (id int)')
    change.close()
    run([setup,'manage','rollback'],check=True)
    assert (install/'active').read_text()==first
    connection=sqlite3.connect(data)
    assert not connection.execute("select 1 from sqlite_master where name='post_update'").fetchone()
    connection.close()
    run([setup,'manage','uninstall'],check=True)
    assert data.exists() and not (install/'active').exists() and not pathlib.Path(first).exists()
    assert not list((tmp/'Programs').glob('*.lnk'))
print('Desktop bundle, hidden frame, tray, update, rollback, uninstall, service and snapshots OK')
