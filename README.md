# Confluence-to-Confluence Migration

Forge Custom UI app for migrating Confluence Cloud content from one `*.atlassian.net` site to another.

## Migrated Content

- Spaces
- Pages
- Parent-child page hierarchy
- Page body in Confluence storage format
- Attachments
- Footer comments and nested replies
- Labels
- Macro storage markup, retained for compatible macros and reported for review
- Reactions, captured as a report of like account IDs because Confluence exposes likes through read APIs but does not let an app replay another user's reaction

## How It Works

The global page collects source and target Confluence credentials. The resolver then calls both sites directly using Basic authentication with Atlassian API tokens. This is necessary because a Forge app installation is scoped to one host product site, while this use case needs to access two different Confluence Cloud tenants.

The app exposes two backend operations:

- `assessMigration`: verifies both sites, reads selected spaces, and estimates page, attachment, comment, reaction, and macro work.
- `runMigration`: creates missing spaces, creates pages in hierarchy order, migrates labels, uploads attachments, recreates footer comment threads, and returns an execution report.

The UI defaults to dry-run mode and a 25-page migration window so large migrations can be tested in smaller batches before switching to `Migrate`.

## Setup

Install dependencies in both project roots:

```bash
npm install
cd static/hello-world
npm install
```

Build the Custom UI:

```bash
cd static/hello-world
npm run build
```

Validate and deploy from the Forge app root:

```bash
forge lint
forge deploy --non-interactive --e development
```

If this is already installed and you changed the manifest permissions, upgrade the installation:

```bash
forge install --non-interactive --upgrade --site <site-url> --product confluence --environment development
```

## Operational Notes

- Site URLs must be `*.atlassian.net`; the manifest egress policy only allows those hosts.
- The API token users need permission to read the source spaces and create spaces/pages/comments/attachments in the target.
- Attachments are streamed through the resolver, so very large files may need smaller migration batches.
- Inline comments and page restrictions are not recreated in this version.
- Existing target spaces are reused. Existing target pages with duplicate titles are not overwritten; Confluence may reject duplicates under the same parent.
