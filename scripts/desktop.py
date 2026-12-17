"""Build unpacked desktop extensions without modifying the shared source tree."""
import argparse
import datetime
import io
import json
import re
from pathlib import Path
import subprocess
import zipfile

from release import ROOT, package


# Local builds only. The converter derives the app identifier from the final name.
SAFARI_ID = 'dev.mediatheka.local.Mediatheka'


def configure_safari(project, version):
	config = project / 'Mediatheka.xcodeproj/project.xcproj'
	text = config.read_text()
	if any(f'"PRODUCT_BUNDLE_IDENTIFIER": "{identifier}"' not in text
			for identifier in (SAFARI_ID, SAFARI_ID + '.Extension')):
		raise ValueError('Unexpected Safari app or extension identifier')
	parts = version.split('.')
	for key, value in [('MARKETING_VERSION', '.'.join(parts[:3])),
			('CURRENT_PROJECT_VERSION', parts[3] if len(parts) == 4 else '1')]:
		text, count = re.subn(f'"{key}": "[0-9.]+"', f'"{key}": "{value}"', text)
		if count != 2:
			raise ValueError(f'Expected two {key} settings')
	config.write_text(text)

	# Replace the converter's sample handler, which echoes and logs arbitrary messages.
	handler = project / 'Mediatheka Extension/SafariWebExtensionHandler.swift'
	if not handler.is_file():
		raise ValueError('Missing Safari native message handler')
	handler.write_bytes((ROOT / 'scripts/SafariWebExtensionHandler.swift').read_bytes())

	app = project / 'Mediatheka'
	icons = app / 'Assets.xcassets/AppIcon.appiconset'
	source = ROOT / 'extension/images/archivar.svg'
	for item in json.loads((icons / 'Contents.json').read_text())['images']:
		size = int(item['size'].split('x')[0]) * int(item['scale'][:-1])
		subprocess.run(['magick', '-background', 'none', '-density', '1536', str(source),
			'-resize', f'{size}x{size}', '-strip', 'PNG32:' + str(icons / item['filename'])], check=True)
	(app / 'Resources/Icon.png').write_bytes((icons / 'mac-icon-128@2x.png').read_bytes())


def build(browser, output, version=None):
	if version is not None:
		if not re.fullmatch(r'[1-9][0-9]{3}\.[1-9][0-9]?\.[1-9][0-9]?\.[1-9][0-9]{0,4}', version):
			raise ValueError('Expected YYYY.M.D.N without leading zeroes')
		year, month, day, run = map(int, version.split('.'))
		datetime.date(year, month, day)
		if run > 65535:
			raise ValueError('Browser build number exceeds 65535')
	data = package(version, browser=browser)
	output.mkdir(parents=True, exist_ok=False)
	(output / f'mediatheka-{browser}.zip').write_bytes(data)
	with zipfile.ZipFile(io.BytesIO(data)) as archive:
		archive.extractall(output / 'extension')
		version = json.loads(archive.read('manifest.json'))['version']
	if browser == 'safari':
		subprocess.run([
			'xcrun', 'safari-web-extension-converter', str(output / 'extension'),
			'--project-location', str(output), '--app-name', 'Mediatheka',
			'--bundle-identifier', SAFARI_ID, '--macos-only', '--swift', '--copy-resources', '--no-open', '--no-prompt',
		], check=True)
		configure_safari(output / 'Mediatheka', version)


if __name__ == '__main__':
	parser = argparse.ArgumentParser(description=__doc__)
	parser.add_argument('browser', choices=['chrome', 'safari'])
	parser.add_argument('--output', type=Path)
	parser.add_argument('--version', help='Browser build version YYYY.M.D.N')
	args = parser.parse_args()
	build(args.browser, (args.output or ROOT / 'dist' / args.browser).resolve(), args.version)
