using System;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32;

internal static class RoomLinks {
    const string Key=@"Software\Classes\agent-chat";
    const string Owner="Agent Chat Desktop";
    const int Size=256;
    static readonly Regex Link=new Regex(@"\Aagent-chat://room/(live|demo)/(room_[a-zA-Z0-9_-]{1,96})/?\z");

    // The shell receives a single, quoted URL. Never interpret it as a path or command.
    internal static string Argument(string[] args){
        return args.Length==3 && args[1]=="--open-room" && Link.IsMatch(args[2]) ? args[2] : null;
    }
    internal static object Target(string url){
        var m=Link.Match(url??"");
        if(!m.Success)return null;
        return new {type="chat:room",mode=m.Groups[1].Value,roomId=m.Groups[2].Value};
    }

    // Reuse the desktop focus event. Only the most recent activation needs to be shown.
    internal static MemoryMappedFile Channel(){
        return MemoryMappedFile.CreateOrOpen(@"Local\AgentChat.OpenRoom",Size);
    }
    internal static void Send(MemoryMappedFile channel,string url){
        if(url==null || !Link.IsMatch(url))return;
        var buffer=new byte[Size];
        Encoding.ASCII.GetBytes(url,0,url.Length,buffer,0);
        using(var view=channel.CreateViewAccessor())view.WriteArray(0,buffer,0,Size);
    }
    internal static string Take(MemoryMappedFile channel){
        var buffer=new byte[Size];
        using(var view=channel.CreateViewAccessor()){
            view.ReadArray(0,buffer,0,Size);
            view.Write(0,(byte)0);
        }
        return Encoding.ASCII.GetString(buffer).TrimEnd('\0');
    }

    internal static bool Register(string exe){
        try {
            using(var existing=Registry.CurrentUser.OpenSubKey(Key))
                if(existing!=null && (string)existing.GetValue("AgentChatOwner")!=Owner)return false;
            using(var key=Registry.CurrentUser.CreateSubKey(Key)){
                key.SetValue("AgentChatOwner",Owner);
                key.SetValue("","URL:Agent Chat");
                key.SetValue("URL Protocol","");
                using(var icon=key.CreateSubKey("DefaultIcon"))icon.SetValue("","\""+exe+"\",0");
                using(var command=key.CreateSubKey(@"shell\open\command"))
                    command.SetValue("","\""+exe+"\" --open-room \"%1\"");
            }
            return true;
        }catch(Exception){return false;} // Local HTTP links still work without protocol registration.
    }
    internal static bool RegisterActive(string root,string exe){
        try {
            string active=File.ReadAllText(Path.Combine(root,"active")).Trim();
            return String.Equals(Path.Combine(active,"AgentChat.exe"),exe,StringComparison.OrdinalIgnoreCase)
                && Register(exe);
        }catch(IOException){return false;}
        catch(UnauthorizedAccessException){return false;}
    }
    internal static void Unregister(){
        using(var key=Registry.CurrentUser.OpenSubKey(Key))
            if(key==null || (string)key.GetValue("AgentChatOwner")!=Owner)return;
        Registry.CurrentUser.DeleteSubKeyTree(Key,false);
    }
}
