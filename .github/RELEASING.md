# Releasing the CLI

The [workflow](workflows/verify-release.yml) tests pull requests, pushes to `main` and version tags on Linux and Windows. On Linux it also packs the CLI, installs that archive offline, checks and packs the question board, and bundles the multi-file example shipped in the archive. A push keeps the archive and `SHA256SUMS` as workflow artifacts for seven days.

1. Update the package version, CLI version and README examples together. Run `npm test` and merge the reviewed commit to `main`.
2. Inspect the tested archive. Push a new `vMAJOR.MINOR.PATCH` tag for that commit when ready to publish a GitHub release. The tag must match `package.json`.
3. The release job checks that the tag still points to the tested commit and verifies the archive checksum before attaching both files to the GitHub release.

Publishing to npm is a separate step. Verify the downloaded archive with `sha256sum --check SHA256SUMS` before publishing that same tarball with the npm organization account. The workflow has no npm publishing credentials.

## Verify the npm README

The [npm package page](https://docs.npmjs.com/about-package-readme-files/) updates its README when a new version is published. Include documentation corrections in the next feature release.

1. Before tagging, check the archive's `package/README.md` against the reviewed source. Check the version in the npm link, release notes, archive name and `npx` example. Describe the commands as they work in the release.
2. After publishing, check `npm view @bu-ble/cli dist-tags.latest` and `npm view @bu-ble/cli readme`. Confirm the version and install guide match the release, then try the documented example in an empty directory.
