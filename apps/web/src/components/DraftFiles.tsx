import { useEffect, useState, type DragEvent } from 'react';
import { Icon } from './Icon';

type Uploads = { files: File[]; setFiles: (files: File[]) => void; sending: boolean };
const isFile = (data: DataTransfer | null) => data?.types.includes('Files');

export function useFileDrop(
  roomId: string,
  { files, setFiles, sending, setErrorMsg }: Uploads & { setErrorMsg: (error: string) => void },
) {
  const [active, show] = useState(false);
  useEffect(() => {
    show(false);
    // A misplaced file must never navigate the webview away from an unsent draft.
    function preventNavigation(e: globalThis.DragEvent) {
      if (!isFile(e.dataTransfer)) return;
      e.preventDefault();
      if (e.type === 'drop') show(false);
    }
    const reset = () => show(false);
    window.addEventListener('dragover', preventNavigation);
    window.addEventListener('drop', preventNavigation);
    window.addEventListener('blur', reset);
    window.addEventListener('dragend', reset);
    return () => {
      window.removeEventListener('dragover', preventNavigation);
      window.removeEventListener('drop', preventNavigation);
      window.removeEventListener('blur', reset);
      window.removeEventListener('dragend', reset);
    };
  }, [roomId]);
  function hover(e: DragEvent) {
    if (!isFile(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = roomId && !sending ? 'copy' : 'none';
    show(!!roomId && !sending);
  }
  return {
    'data-drop': active || undefined,
    onDragEnter: hover,
    onDragOver: hover,
    onDragLeave(e: DragEvent) {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) show(false);
    },
    onDropCapture(e: DragEvent) {
      if (!isFile(e.dataTransfer)) return;
      e.preventDefault();
      show(false);
      if (!roomId || sending) return;
      if (Array.from(e.dataTransfer.items).some((i) => i.webkitGetAsEntry?.()?.isDirectory)) {
        setErrorMsg('请拖入文件，文件夹可压缩后添加');
        return;
      }
      setFiles([...files, ...Array.from(e.dataTransfer.files)]);
    },
  };
}

export function DraftFiles({ files, setFiles, sending }: Uploads) {
  return (
    <>
      <label className="pick" title="点击选择或拖入聊天区域 · 最多 6 个，共 16 MiB">
        <Icon name="clip" />
        附件
        <input
          type="file"
          aria-label="添加附件"
          multiple
          disabled={sending}
          onChange={(e) => {
            setFiles([...files, ...Array.from(e.target.files ?? [])]);
            e.target.value = '';
          }}
        />
      </label>
      {files.length > 0 && (
        <div className="draft-files" aria-label="待发送附件">
          {files.map((file, i) => (
            <span className="draft-file" key={i} title={file.name}>
              <span>{file.name}</span>
              <button
                type="button"
                disabled={sending}
                aria-label={'移除附件 ' + file.name}
                onClick={() => setFiles(files.filter((_, j) => i !== j))}
              >
                <Icon name="close" size={14} />
              </button>
            </span>
          ))}
        </div>
      )}
    </>
  );
}
