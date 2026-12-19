# Contributing to CongRead

Thank you for helping improve CongRead. This document explains how to run the project and propose a change.

## Development setup

1. Use Windows x64 for the supported desktop target.
2. Install Node.js 24.12 or newer. Do not use Node.js 24.16.x for packaging.
3. Clone the repository and install dependencies:

```bash
npm ci
npm start
```

## Before you open a pull request

1. Keep the change focused on one problem.
2. Add or update tests for the behavior you changed.
3. Run the full local verification:

```bash
npm run verify
npm run test:gitignore
```

4. Do not commit certificates, private keys, personal books, user libraries, or build output.
5. Describe the user-visible effect and the verification you ran.

## Reporting bugs

Use the bug report template and include the CongRead version, Windows version, file format, and steps to reproduce. Do not attach private books.

## Security issues

Do not file public issues for vulnerabilities. Follow [SECURITY.md](SECURITY.md).
