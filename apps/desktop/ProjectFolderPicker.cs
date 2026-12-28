using System;
using System.Runtime.InteropServices;

// The .NET Framework FolderBrowserDialog uses a tree. Use the Shell's
// Explorer dialog on the desktop STA instead, without changing the process cwd.
internal static class ProjectFolderPicker {
    const uint NoChangeDir=0x8, PickFolders=0x20, ForceFileSystem=0x40,
        AllowMultiSelect=0x200, PathMustExist=0x800, FileSystemPath=0x80058000;
    const int Cancelled=unchecked((int)0x800704C7);

    internal static string[] Show(IntPtr owner){
        var dialog=(IFileOpenDialog)new FileOpenDialog();
        try{
            uint options;
            dialog.GetOptions(out options);
            dialog.SetOptions(options|PickFolders|ForceFileSystem|AllowMultiSelect|PathMustExist|NoChangeDir);
            dialog.SetTitle("选择项目源文件夹");
            int hr=dialog.Show(owner);
            if(hr==Cancelled)return new string[0];
            Marshal.ThrowExceptionForHR(hr);
            IShellItemArray selection;
            dialog.GetResults(out selection);
            try{
                uint count;
                selection.GetCount(out count);
                var paths=new string[count];
                for(uint i=0;i<count;i++){
                    IShellItem folder;
                    selection.GetItemAt(i,out folder);
                    try{folder.GetDisplayName(FileSystemPath,out paths[i]);}
                    finally{Marshal.ReleaseComObject(folder);}
                }
                return paths;
            }finally{Marshal.ReleaseComObject(selection);}
        }finally{Marshal.ReleaseComObject(dialog);}
    }

    // Preserve the inherited COM slot order. Unused methods are placeholders.
    [ComImport,Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")]
    class FileOpenDialog {}

    [ComImport,Guid("D57C7288-D4AD-4768-BE02-9D969532D960"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IFileOpenDialog {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes();
        void SetFileTypeIndex();
        void GetFileTypeIndex();
        void Advise();
        void Unadvise();
        void SetOptions(uint options);
        void GetOptions(out uint options);
        void SetDefaultFolder();
        void SetFolder();
        void GetFolder();
        void GetCurrentSelection();
        void SetFileName();
        void GetFileName();
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel();
        void SetFileNameLabel();
        void GetResult();
        void AddPlace();
        void SetDefaultExtension();
        void Close();
        void SetClientGuid();
        void ClearClientData();
        void SetFilter();
        void GetResults(out IShellItemArray items);
    }

    [ComImport,Guid("B63EA76D-1F85-456F-A19C-48159EFA858B"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItemArray {
        void BindToHandler();
        void GetPropertyStore();
        void GetPropertyDescriptionList();
        void GetAttributes();
        void GetCount(out uint count);
        void GetItemAt(uint index,out IShellItem item);
    }

    [ComImport,Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem {
        void BindToHandler();
        void GetParent();
        void GetDisplayName(uint type,[MarshalAs(UnmanagedType.LPWStr)] out string name);
    }
}
