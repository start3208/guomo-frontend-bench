"""用自备的原始 FLAC 还原两个字节级一致的单文件作品。"""
import argparse
import base64
import hashlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MODELS = {
    'minimax-m4': 'd648cd1c82ec22dcd4fc22550649eba07c5e43e73a535f0c520a64b640b623af',
    'kimi-k3.1-pro': 'e2552533d03f221ca8d8ac071c08d4fbb70d444575cbd4abacc6bdf5fc1fe9c3',
}

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('audio', type=Path)
    args = parser.parse_args()
    encoded = base64.b64encode(args.audio.read_bytes())
    for model, digest in MODELS.items():
        src = ROOT / 'submissions' / 'ep02' / '06-pv' / model / 'index.html'
        html = src.read_bytes()
        marker = b'__SUPPLIED_FLAC_BASE64__'
        if html.count(marker) != 1:
            raise SystemExit(f'{model} 源文件中的音频占位符有变化')
        if model == 'kimi-k3.1-pro':
            html = html.replace('audio.src="春嵐.flac"'.encode(),
                                '$("introNote").textContent="正在载入内嵌音轨……"'.encode(), 1)
        html = html.replace(marker, encoded)
        if hashlib.sha256(html).hexdigest() != digest:
            raise SystemExit(f'{model} 的校验失败，请核对录音版本与源码')
        out = ROOT / 'restore-output' / model / 'index.html'
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(html)
        print(f'{out.relative_to(ROOT)}  SHA256 {digest}')

if __name__ == '__main__':
    main()
