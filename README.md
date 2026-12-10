# Course admin

This repository runs every team site for Introduction to Advertising. You work in the dashboard. It saves your choices, and the sync applies them to GitHub in about a minute.

Dashboard: https://rbs-advertising.github.io/course-admin/

## One time setup

The dashboard and the sync both use one token. Only you can create it.

1. Open https://github.com/settings/tokens/new (Settings, Developer settings, Personal access tokens, Tokens (classic), Generate new token).
2. Note: `course admin`. Expiration: the end of the academic year.
3. Scopes: check **repo**, **workflow**, and **admin:org**.
4. Click **Generate token** and copy it. Save it in your password manager.
5. In this repository, open **Settings**, then **Secrets and variables**, then **Actions**, then **New repository secret**. Name it `ADMIN_TOKEN` and paste the token.
6. Open the dashboard and paste the same token to sign in.

When the token expires, make a new one, replace the secret, and sign in to the dashboard with it.

## Everyday work in the dashboard

| You want to | Do this |
|---|---|
| Start a semester | Click **New semester or campus**. You can copy tasks and section locks from the one shown now. |
| Add students | **Students and teams**, then **Add students**. In Canvas, open Grades, then Export, and drop that file in. Emails come from each NetID. |
| Create a team | **New team**. Enter the brand. The site address fills itself in. |
| Assign students | Drag each student card onto a team, then click **Save and apply**. Each student gets a GitHub email invitation that opens their own team site and nothing else. |
| Move or remove a student | Drag the card to another team, or click the card and choose **Remove from course**. |
| Add, change, or delete a task | **Tasks**. A task applies to every team in the semester and campus shown, and to no other. |
| Open or close a task now | **Tasks**, then **Open now** or **Closed**. **Follow dates** returns it to its open and due times. |
| Lock or unlock a section | **Sections**. Make an exception for one team at the bottom of that page. |
| Approve an edit to a locked page | **Overview** lists every change waiting for you. Open it, read **Files changed**, approve, and merge. Close it to reject. |
| Comment on a team's work | Open the team site. Click **Comment** under any heading, or select text and click **Comment on selected text**. |
| End a semester | Click **Edit team** on each team and check **Archived**. The site stays online and becomes read only. |

Nothing changes for students until you click **Save and apply**.

## What students do

1. Accept the email invitation. A student without a GitHub account creates one from that email.
2. Open the team site and choose the name the site shows for them.
3. Add decisions, evidence, AI log entries, meeting notes, and milestones with the red form buttons on each page.

When a student accepts, the sync matches their GitHub username to the roster. If two students on one team accept in the same 15 minutes, the dashboard asks you to pick which username belongs to whom.

## Privacy

- The roster, with names and emails, is kept in `course-records`, a private repository. Students cannot see it.
- Team sites are public. They show each student's GitHub username or the name the student chose, never the roster name.
- `status.json` in this repository is public and holds no names or emails.

## What runs where

- `sync.py` runs from `.github/workflows/sync.yml` when the dashboard saves, every 15 minutes, and when you click **Run the sync now** in the dashboard. GitHub can delay scheduled runs by several minutes, so a task may lock a few minutes after its due time. The frozen copy for grading is always the last change saved before the due time.
- The sync keeps the organization locked down. Members have no access to any repository except their own team's, and cannot create repositories.
- Locks are enforced by a rule on each team site. A change to a locked file needs approval from the `instructors` team (you).
- GitHub allows 50 email invitations per day for an organization younger than one month and 500 after that. If the limit is reached, the sync sends the rest on its next runs.
- GitHub invitations expire after 7 days. The dashboard shows **Invitation failed** for those. Click the student and choose **Send the invitation again**.
- GitHub pauses scheduled workflows in a public repository after 60 days without activity. If that happens during a break, open the Actions tab and turn the workflow back on.

## Files

| File | What it holds |
|---|---|
| `index.html`, `admin.js`, `admin.css` | The dashboard |
| `settings.json` | Organization, instructor, time zone, campuses, email domain |
| `config.json` | Teams, section locks for each semester and campus, tasks. Written by the dashboard. |
| `status.json` | Team status for the dashboard. Written by the sync. |
| `sync.py` | Applies everything to GitHub |
| `course-records/roster.json` | Private. Students, emails, team assignments. Written by the dashboard. |
| `course-records/invites.json` | Private. Invitation status for each student. Written by the sync. |
