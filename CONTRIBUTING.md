# Contributing

Start with a focused issue or pull request where repository access allows. Describe the problem,
the proposed change, and how you checked it. Maintainers decide which changes to integrate and
credit accepted contributions. A proposal does not grant direct write access or guarantee review
or merge.

## Before proposing a change

- Read [installation guidance](docs/install.md) and [testing guidance](docs/operations/testing.md).
- Keep changes limited to one issue and aim to stay under the 4,000-line PR soft limit
  (`additions + deletions`, including tests; lockfiles and generated outputs excluded). Split larger
  changes into smaller PRs when possible, or explain why a split cannot be achieved in the PR
  description. For behavior or data changes, explain the expected impact and include a focused test
  or a way to reproduce the result with synthetic data.
- Submit only code, text, or assets you have the right to contribute. Preserve required license and
  attribution notices.
- Use a disposable local environment. Do not test on an existing installation or copy real photos,
  animal-care records, backups, configuration, or private infrastructure details into a contribution.

## Checks

Run the smallest relevant check and include the exact command and result in your proposal. For a
project tracker change, use `npm run check:project-docs`. For a code change, see the
[testing guide](docs/operations/testing.md) for running the affected test.

Approved fork-safe GitHub-hosted pull request checks run read-only for advisory feedback, without
access to private packages or secrets. `npm run ci:all` remains the complete maintainer pre-merge gate.

## Reporting a security concern

Do not report suspected vulnerabilities in a public issue or pull request. Follow [SECURITY.md](SECURITY.md).
