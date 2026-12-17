#!/usr/bin/env python3
"""Synthetic Netscape interoperability check; never accesses browser cookies."""
import http.cookiejar
import io
import subprocess

source = """
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync('extension/background.js', 'utf8');
const start = source.indexOf('function buildCookieLine(');
const end = source.indexOf('async function getCookieLines', start);
const context = vm.createContext({});
vm.runInContext(source.slice(start, end), context);
console.log('# Netscape HTTP Cookie File');
for (const secure of [true, false]) {
 console.log(context.buildCookieLine({domain:'.youtube.com',path:'/',secure,httpOnly:true,expirationDate:1900000000,name:secure?'secure':'plain',value:'synthetic'}));
}
"""
text = subprocess.check_output(['node', '-e', source], text=True)
jar = http.cookiejar.MozillaCookieJar()
# Python's stdlib ignores the yt-dlp HttpOnly extension; validate its prefix,
# then parse the underlying Netscape fields with the native parser.
assert text.count('#HttpOnly_.youtube.com') == 2
jar._really_load(io.StringIO(text.replace('#HttpOnly_', '')), '<synthetic>', True, True)
cookies = {cookie.name: cookie for cookie in jar}
assert cookies['secure'].secure is True
assert cookies['plain'].secure is False
assert all(cookie.domain_initial_dot for cookie in jar)
print('synthetic Netscape stdlib parser checks passed')
