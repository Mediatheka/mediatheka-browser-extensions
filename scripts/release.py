import io
import json
from pathlib import Path
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def package(version=None, *, browser="firefox"):
	out = io.BytesIO()
	with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as archive:
		for path in sorted((ROOT / 'extension').rglob('*')):
			if path.is_symlink():
				raise ValueError('Symlink in extension')
			if not path.is_file() or path.name in {'manifest.json', 'manifest-chrome.json', 'manifest-firefox.json'}:
				continue
			archive.writestr(zipfile.ZipInfo(path.relative_to(ROOT / 'extension').as_posix()), path.read_bytes())
		if browser not in ('firefox', 'chrome', 'safari'):
			raise ValueError('Unknown browser')
		name = 'firefox' if browser == 'firefox' else 'chrome'
		manifest = json.loads((ROOT / f'extension/manifest-{name}.json').read_text())
		if browser == 'safari':
			manifest['permissions'].append('nativeMessaging')
			manifest['background'] = {'scripts': ['background.js']}
			del manifest['options_ui']['open_in_tab']
		if version:
			manifest['version'] = version
		archive.writestr(zipfile.ZipInfo('manifest.json'), json.dumps(manifest).encode())
	return out.getvalue()


if __name__ == '__main__':
	import argparse
	parser = argparse.ArgumentParser()
	parser.add_argument('--version')
	args = parser.parse_args()
	output = ROOT / 'dist/mediatheka-firefox-unsigned.xpi'
	output.parent.mkdir(exist_ok=True)
	output.write_bytes(package(args.version))
