# Mediatheka browser extensions

- deploy: experimental
- Run the checks in .github/workflows/check.yml before publication.
- Keep dev builds private. Publish verified candidates as immutable edge prereleases after main passes. Only an approved stable promotion can set GitHub latest. Reuse the verified files unchanged.
- Keep signing credentials outside GitHub. Never distribute locally signed Safari apps publicly.
