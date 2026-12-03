# Security Policy

Audinoo takes the security of user accounts, generated content, payments, and infrastructure seriously.

## Reporting a vulnerability

**Do not publish exploitable security details in a public issue.**

Please report suspected vulnerabilities privately to the project maintainer using the contact channel listed in [SUPPORT.md](SUPPORT.md). Include:

- A concise description of the issue and its potential impact.
- The affected page, endpoint, component, or version, if known.
- Reproduction steps or a proof of concept that does not access other users' data.
- Any suggested mitigation.

Please allow the maintainer reasonable time to investigate and prepare a fix before public disclosure. Do not access, modify, or download data belonging to other users. Do not disrupt production services or perform destructive testing.

## Scope and safe testing

- Test only accounts and data you own or have explicit permission to use.
- Do not run denial-of-service, spam, social-engineering, or destructive tests.
- Never include API keys, access tokens, passwords, payment details, or personal data in reports.
- If a secret has been exposed, report it immediately and rotate it; deleting it from the latest commit alone may not remove it from Git history.

## Supported versions

Security fixes are applied to the current production version where reasonably possible. There is no formal long-term support schedule at this time.

Thank you for helping keep Audinoo and its users safe.
