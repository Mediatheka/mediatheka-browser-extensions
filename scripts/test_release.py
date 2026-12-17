#!/usr/bin/env python3
"""Run with python3 scripts/test_release.py."""
import io
import json
from pathlib import Path
import tempfile
import zipfile
import release
import desktop

for browser in ('chrome', 'safari'):
	data = release.package(browser=browser)
	assert data == release.package(browser=browser)
	with zipfile.ZipFile(io.BytesIO(data)) as archive:
		manifest = json.loads(archive.read('manifest.json'))
		assert manifest['manifest_version'] == 3
		assert set(manifest['permissions']) == {'storage', 'scripting', 'activeTab'} | ({'nativeMessaging'} if browser == 'safari' else set())
		assert not manifest['host_permissions']
		# The website bridge is injected on granted server hosts only, never declared broadly.
		assert [entry['matches'] for entry in manifest['content_scripts']] == [['https://www.youtube.com/*', 'https://m.youtube.com/*']]
		assert manifest['optional_permissions'] == ['cookies']
		assert 'browser_specific_settings' not in manifest
		assert manifest['background'] == ({'scripts': ['background.js']} if browser == 'safari' else {'service_worker': 'background.js'})
		assert ('open_in_tab' in manifest['options_ui']) == (browser == 'chrome')
		for script in ('script.js', 'background.js', 'session.js', 'page.js', 'popup.js', 'settings.js'):
			assert archive.read(script) == (release.ROOT / 'extension' / script).read_bytes()

with tempfile.TemporaryDirectory() as tmp:
	output = Path(tmp) / 'chrome'
	desktop.build('chrome', output, '2026.12.16.123')
	assert json.loads((output / 'extension/manifest.json').read_text())['version'] == '2026.12.16.123'
	assert (output / 'mediatheka-chrome.zip').read_bytes() == release.package('2026.12.16.123', browser='chrome')
	for bad in ['2026.12.16.65536', '2026.12.16.0', '2026.13.1.1', '2026.01.01.1', '../../other']:
		try:
			desktop.build('chrome', Path(tmp) / 'invalid', bad)
		except ValueError:
			pass
		else:
			raise AssertionError(bad)
		assert not (Path(tmp) / 'invalid').exists()

version = '2026.12.16.123'
data = release.package(version)
assert data == release.package(version)
with zipfile.ZipFile(io.BytesIO(data)) as archive:
	assert 'manifest.json' in archive.namelist()
	assert 'manifest-chrome.json' not in archive.namelist()
	shipped = json.loads((release.ROOT / 'extension/manifest-firefox.json').read_text())
	shipped['version'] = version
	assert json.loads(archive.read('manifest.json')) == shipped
	assert shipped['permissions'] == ['storage', 'activeTab']
	assert [entry['matches'] for entry in shipped['content_scripts']] == [['https://www.youtube.com/*', 'https://m.youtube.com/*']]
	settings = shipped['browser_specific_settings']
	assert settings['gecko']['strict_min_version'] == '140.0'
	assert settings['gecko_android']['strict_min_version'] == '142.0'
	assert archive.read('page.js') == (release.ROOT / 'extension/page.js').read_bytes()
