# Security policy

## Supported versions

Only the latest release receives fixes.

## Reporting a vulnerability

Open a private security advisory on GitHub, or email thf85@qq.com. Please do not open a
public issue.

## Threat model

hive-tasks runs inside the repository it coordinates, with the privileges of the user
who runs it:

- task cards, leases and the board are visible to anyone who can read the repository;
- a task card contains free text (title, goal); treat it as untrusted input when
  rendering it anywhere;
- claims are advisory: anyone who can push can move refs/hive/v1/** directly;
- no network access is performed and no repository-supplied code is executed.
