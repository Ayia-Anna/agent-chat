using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using Microsoft.Win32;

partial class Setup {
    static readonly string Root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"AgentChat");
    static readonly string Programs=Environment.GetFolderPath(Environment.SpecialFolder.Programs);
    static readonly string Startup=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup),"Agent Chat.lnk");
    static readonly string Active=Path.Combine(Root,"active");
    static readonly string Previous=Path.Combine(Root,"previous");
    const string RegistryPath=@"Software\Microsoft\Windows\CurrentVersion\Uninstall\AgentChat";
    const string Manifest=".agent-chat-files";
    static bool Same(string x,string y){return String.Equals(x,y,StringComparison.OrdinalIgnoreCase);}
    static bool Inside(string path,string root){return path.StartsWith(root+@"\",StringComparison.OrdinalIgnoreCase);}
    static void CheckPath(string path){
        for(string p=path;p!=null;p=Path.GetDirectoryName(p)){
            try{
                if((File.GetAttributes(p)&FileAttributes.ReparsePoint)!=0)
                    throw new IOException("不能通过目录联接或符号链接安装或清理程序："+p);
            }catch(FileNotFoundException){}catch(DirectoryNotFoundException){}
        }
    }
    static string InstallBase(string slot){
        Guid id;
        string parent=Path.GetDirectoryName(slot);
        if(!Guid.TryParseExact(Path.GetFileName(slot),"D",out id)||!Same(Path.GetFileName(parent),"versions")||
           !Same(slot,Path.GetFullPath(slot)))throw new InvalidDataException("安装位置记录无效");
        return Path.GetDirectoryName(parent);
    }
    static string Destination(string value,string existing){
        value=value.Trim().TrimEnd('\\','/');
        if(!Regex.IsMatch(value,@"^[A-Za-z]:[\\/]")||value.Skip(2).Contains(':')||
            value.Split('\\','/').Any(s=>s.EndsWith(".")||s.EndsWith(" ")))
            throw new IOException("请选择本机磁盘上的独立子目录。");
        string path=Path.GetFullPath(value);
        if(Path.GetDirectoryName(path)==null||Inside(Root,path)||Inside(path,Root)||
           (Same(path,Root)&&!Same(existing,Root))||File.Exists(path))
            throw new IOException("无法使用磁盘根目录、数据目录或现有文件。");
        CheckPath(path);
        CheckPath(Path.Combine(path,"versions"));
        if(!Same(path,existing)&&Directory.Exists(path)&&Directory.EnumerateFileSystemEntries(path).Any())
            throw new IOException("新安装位置必须是空目录，请在所选位置下新建 Agent Chat 文件夹。");
        return path;
    }
    // Secondary drives frequently grant Modify to all authenticated users.
    // Apply a private ACL only to directories created by the installer.
    static void CreateProgramDirectory(string path){
        CheckPath(path);
        if(Directory.Exists(path))return;
        var acl=new DirectorySecurity();
        acl.SetAccessRuleProtection(true,false);
        using(var user=WindowsIdentity.GetCurrent()){
            foreach(var sid in new[]{user.User,new SecurityIdentifier(WellKnownSidType.LocalSystemSid,null),
                                     new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid,null)})
                acl.AddAccessRule(new FileSystemAccessRule(sid,FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit,PropagationFlags.None,AccessControlType.Allow));
        }
        Directory.CreateDirectory(path,acl);
        CheckPath(path);
    }
    static void AtomicWrite(string file,params string[] lines){
        CheckPath(file);
        string temp=file+"."+Guid.NewGuid()+".tmp";
        try{
            File.WriteAllText(temp,String.Join("\n",lines));
            if(File.Exists(file))File.Replace(temp,file,null);
            else File.Move(temp,file);
        }finally{File.Delete(temp);}
    }
    static void Link(string name,string file,string args){
        dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
        dynamic link=shell.CreateShortcut(Path.Combine(Programs,name+".lnk"));
        link.TargetPath=file;link.WorkingDirectory=Path.GetDirectoryName(file);link.Arguments=args;
        link.IconLocation=file+",0";link.Save();
    }
    static void Activate(string folder){
        string exe=Path.Combine(folder,"AgentChat.exe"),maint=Path.Combine(folder,"Maintenance.exe");
        Link("Agent Chat",exe,""); Link("Agent Chat 维护",maint,"manage");
        if(File.Exists(Startup))File.Copy(Path.Combine(Programs,"Agent Chat.lnk"),Startup,true);
        using(var key=Registry.CurrentUser.CreateSubKey(RegistryPath)){
            key.SetValue("DisplayName","Agent Chat");
            key.SetValue("DisplayIcon","\""+exe+"\",0");
            string version=Path.Combine(folder,"VERSION");
            key.SetValue("DisplayVersion",File.Exists(version)?File.ReadAllText(version).Trim():"0.2");
            key.SetValue("InstallLocation",InstallBase(folder));
            key.SetValue("UninstallString","\""+maint+"\" uninstall");
            key.SetValue("QuietUninstallString","\""+maint+"\" uninstall --quiet");
            key.SetValue("NoModify",1);key.SetValue("NoRepair",1);
        }
        AtomicWrite(Active,folder);
        RoomLinks.Register(exe);
    }
    static void RemoveRegistration(){
        RoomLinks.Unregister();
        foreach(string file in new[]{Path.Combine(Programs,"Agent Chat.lnk"),Path.Combine(Programs,"Agent Chat 维护.lnk"),Startup})
            File.Delete(file);
        Registry.CurrentUser.DeleteSubKeyTree(RegistryPath,false);
        File.Delete(Active);File.Delete(Previous);
    }
    static void EmptyOnly(string folder){
        if(Directory.Exists(folder)&&!Directory.EnumerateFileSystemEntries(folder).Any())Directory.Delete(folder,false);
    }
    // Pre-manifest installs contained this fixed set of files. Never recursively erase a chosen directory.
    static readonly string[] LegacyFiles={
        "AgentChat.exe","Maintenance.exe","VERSION","node.exe","AgentChat-LICENSE.txt","NODE-LICENSE.txt",
        "LICENSE.txt","NOTICE.txt","Microsoft.Web.WebView2.Core.dll","Microsoft.Web.WebView2.WinForms.dll",
        "WebView2Loader.dll",@"apps\web\dist\index.html",@"packages\server\package.json",
        @"packages\server\src\cli.mjs",@"packages\server\src\cli.ts",@"packages\server\src\credentials.ts",
        @"packages\server\src\codex-keeper.mjs",@"plugins\install-antigravity.mjs",
        @"plugins\antigravity-agent-chat\client.mjs",@"plugins\antigravity-agent-chat\hooks.json",
        @"plugins\antigravity-agent-chat\hooks\correlate-hook.mjs",@"plugins\antigravity-agent-chat\plugin.json",
        @"plugins\antigravity-agent-chat\sidecars\bridge\bridge-sidecar.mjs",
        @"plugins\antigravity-agent-chat\sidecars\bridge\notify-once.mjs",
        @"plugins\antigravity-agent-chat\sidecars\bridge\sidecar.json",
        @"plugins\codex-agent-chat\hooks.json",@"plugins\codex-agent-chat\hooks\correlate-hook.mjs",
        @"plugins\codex-agent-chat\resume-once.mjs"
    };
    static IEnumerable<string> LegacyManifest(string slot){
        var assets=Path.Combine(slot,@"apps\web\dist\assets");
        CheckPath(assets);
        var files=new List<string>(LegacyFiles);
        if(Directory.Exists(assets))
            foreach(string file in Directory.GetFiles(assets))
                if(Regex.IsMatch(Path.GetFileName(file),@"^index-[\w-]+\.(css|js)$"))
                    files.Add(file.Substring(slot.Length+1));
        return files;
    }
    static string SlotFile(string slot,string name){
        if(String.IsNullOrWhiteSpace(name)||name.Contains(':')||Path.IsPathRooted(name)||
           name.Split('/','\\').Any(s=>s==""||s.EndsWith(".")||s.EndsWith(" ")))
            throw new InvalidDataException("无效的安装文件路径");
        string file=Path.GetFullPath(Path.Combine(slot,name));
        if(!Inside(file,slot))throw new InvalidDataException("安装文件越界");
        CheckPath(file);
        return file;
    }
    static void RemoveSlot(string slot){
        CheckPath(slot);
        string list=SlotFile(slot,Manifest);
        bool tracked=File.Exists(list);
        if(!tracked&&!(File.Exists(Path.Combine(slot,"AgentChat.exe"))&&File.Exists(Path.Combine(slot,"Maintenance.exe"))
            &&File.Exists(Path.Combine(slot,"packages/server/src/cli.mjs"))))return;
        var names=tracked?File.ReadAllLines(list):LegacyManifest(slot);
        var files=names.Select(n=>SlotFile(slot,n)).ToList();
        var parents=new HashSet<string>();
        bool self=false;
        foreach(string file in files){
            if(Same(file,Application.ExecutablePath)){self=true;continue;}
            File.Delete(file);
            for(string p=Path.GetDirectoryName(file);!Same(p,slot);p=Path.GetDirectoryName(p))parents.Add(p);
        }
        foreach(string p in parents.OrderByDescending(x=>x.Length))EmptyOnly(p);
        if(self)FinishAfterExit(slot);
        else {File.Delete(list);EmptyOnly(slot);}
    }
    // Windows locks the running image. Only remove that exact file and its manifest after exit.
    // Directory.Delete(...,false) cannot remove user files, a new version, or the data directory.
    static void FinishAfterExit(string slot){
        string shell=Path.Combine(Environment.SystemDirectory,@"WindowsPowerShell\v1.0\powershell.exe");
        const string script=@"
$ErrorActionPreference='Stop'
try{
$p=Get-Process -Id ([int]$env:AC_FINISH_PID) -ErrorAction SilentlyContinue
if($p -and !$p.WaitForExit(120000)){throw 'maintenance still running'}
$dir=$env:AC_FINISH_SLOT
if([IO.Path]::GetFileName([IO.Path]::GetDirectoryName($dir)) -ne 'versions'){throw 'not a version'}
$id=[guid]::ParseExact([IO.Path]::GetFileName($dir),'D')
for($d=[IO.DirectoryInfo]$dir;$d;$d=$d.Parent){if($d.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'unexpected link'}}
$exe=Join-Path $dir 'Maintenance.exe'
$sha=[Security.Cryptography.SHA256]::Create()
try{$hash=[BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($exe))).Replace('-','')}
finally{$sha.Dispose()}
if($hash -ne $env:AC_FINISH_HASH){throw 'image mismatch'}
[IO.File]::Delete($exe)
[IO.File]::Delete((Join-Path $dir '.agent-chat-files'))
for($i=0;$i -lt 3;$i++){
 if([IO.Directory]::GetFileSystemEntries($dir).Length){break}
 [IO.Directory]::Delete($dir,$false)
 $dir=[IO.Path]::GetDirectoryName($dir)
}
}catch{
 [IO.File]::WriteAllText((Join-Path ([IO.Path]::GetTempPath()) 'AgentChat-cleanup-error.txt'),$_.Exception.Message)
 exit 1
}";
        if(!Same(Application.ExecutablePath,Path.Combine(slot,"Maintenance.exe")))throw new IOException("未知的维护工具");
        var start=new ProcessStartInfo(shell,"-NoProfile -NonInteractive -Command \""+script+"\""){
            UseShellExecute=false,CreateNoWindow=true,WorkingDirectory=Path.GetTempPath()
        };
        start.EnvironmentVariables["AC_FINISH_PID"]=Process.GetCurrentProcess().Id.ToString();
        start.EnvironmentVariables["AC_FINISH_SLOT"]=slot;
        using(var sha=System.Security.Cryptography.SHA256.Create())
            start.EnvironmentVariables["AC_FINISH_HASH"]=BitConverter.ToString(sha.ComputeHash(File.ReadAllBytes(Application.ExecutablePath))).Replace("-","");
        Process.Start(start).Dispose();
    }
    // A turn can still be running from this version after the desktop
    // exits. Leave its entire runtime intact until a later cleanup.
    static bool RuntimeInUse(string slot){
        string node=SlotFile(slot,"node.exe");
        if(!File.Exists(node))return false;
        try{
            using(File.Open(node,FileMode.Open,FileAccess.Write,FileShare.None)){}
            return false;
        }catch(IOException){return true;}
        catch(UnauthorizedAccessException){return true;}
    }
    static void Prune(string home,string keep,bool updating=false){
        string versions=Path.Combine(home,"versions");
        CheckPath(versions);
        if(!Directory.Exists(versions))return;
        foreach(string slot in Directory.GetDirectories(versions)){
            Guid id;
            if(Same(slot,keep)||!Guid.TryParseExact(Path.GetFileName(slot),"D",out id))continue;
            if(updating&&RuntimeInUse(slot))continue;
            RemoveSlot(slot);
        }
        EmptyOnly(versions);
        if(!Same(Root,home))EmptyOnly(home);
    }
}
