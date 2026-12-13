# Check CI configuration

Run the checker from the repository root.

```console
$ bun run ci:config
```

It compares Dependabot coverage with the workspace manifests, checks action
pins and validates the relationships between the test, publish and release
jobs. After npm publication, the release job must run the notes command once
and report a failure if the command fails.

The tests run the checker against a temporary copy of the workflows. They
change the release step without publishing a package or editing a release.

```console
$ bun test scripts/check-ci-config
```
