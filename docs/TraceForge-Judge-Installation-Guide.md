# TraceForge AI: installation guide for judges

TraceForge AI turns a product requirements document (PRD) into a reviewed system design, an engineering plan and real Jira work items, inside Jira.

Created by Ayushi Patel and Rachit Patel for Codegeist 2026.

> **[Install TraceForge AI in Jira](https://developer.atlassian.com/console/install/ffc88dfd-8287-4949-a05e-5287e9af6932?signature=AYABeKsXnZo4%2FAtRnX6XjRaZAMMAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBLGVfiKe%2BFPl5pYgD2An%2BnQAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDAdp%2BNc0tlDPRHKV3QIBEIA76PBCNdaUFfTfahwcaifK4%2BY7ZtNBcjQvYxZfKvPHvRZuH%2FW799mv6lH5exzrjER37yDuOnZIa6adPHoAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgHTLf5IPpngHz64%2BCDsVVBiAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMe%2BArTHs4nXp7pW4AAgEQgDu94RUbD9MD%2FWm3rht%2Fq969eDa24rhp2MsatQ7%2F5Bh5zZ44pSWE%2F7JxmbTVaCfjcys4K1%2Fo3%2BZlIZWySgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAfxySNZQB7e0ouTspIQWZJ8AAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAy%2FaesQO6qAMyMx39ACARCAOyTRKCKJ5g858NwSd%2BuK60rxcYq0u%2BdQwqAfiXgDGe4FT8foFZkYhq3tyWFplEYULsrosc7yiieVG2XjAgAAAAAMAAAQAAAAAAAAAAAAAAAAAG0gA3zF52aEWSWCp%2FQQtDD%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADLGqRz7tyHFoHe4PsOkYTE4Gu0Tpjnh3p3xpxQxsxC9RQfuB8DU7pBPbnb6GSLA0rs3ZzuYCEwuC4JQKOM4lQ1ar5g%3D&product=jira)**

## Install

You need a Jira Cloud site where you are a **site admin** (a free site is enough).

1. Open the installation link and select your site.
2. Review the permissions and select **Install**.
3. In Jira, open **Apps** in the navigation and select **TraceForge AI**.

| Permission | Why |
|---|---|
| Read Jira work and projects | Lists your projects and reads work types, fields and your permissions |
| Create and change Jira work | Creates the work items, links and attachments you confirm |
| Read boards and set estimates | Opens the backlog of the project you chose and sets story points when the create form lacks the field |
| App storage | Keeps your designs and plans on your site |
| Send data to `api.groq.com` | AI generation, see below |

TraceForge acts with your own Jira permissions. It never deletes work items and does not change your Jira settings.

The privacy policy is at [docs/privacy-policy/index.html](privacy-policy/index.html).

## External AI

The text of your PRD, your questions and the design context are sent to **GroqCloud** (model `openai/gpt-oss-120b`), an external provider. Do not upload confidential documents. You do not need an AI account or key.

The AI allowance is limited. If it is used up, TraceForge says so, keeps finished work and lets you resume later. The finished example below needs no AI.

## Quick tour without waiting (about 5 minutes)

1. Select **Orderly: e-commerce order management** under "Or open a finished example". It is a real TraceForge result generated earlier, and it is labelled that way. You get your own copy.
2. Read the design. The left side lists the 36 sections. Open a diagram and use zoom, or download it.
3. Select **Engineering plan**. Switch between **Visual** and **Raw**.
4. Notice the coverage message: this older plan has known gaps in its must-have requirements. **Plan missing work** adds them with AI.
5. Select **Approve Engineering Plan**, then **Publish to Jira**.

## Start from your own PRD

1. Drop a PDF, DOCX, Markdown or text file (up to 15 MB and 400,000 characters), or choose a sample PRD.
2. Wait for the design. You can close the page; the work continues in the background.
3. Ask the **AI Architect** questions ("Why PostgreSQL?") or request changes ("Use RabbitMQ instead"). Changes create a new version.
4. Select **Approve**, then **Engineering plan** and **Generate Engineering Plan**.
5. Review the plan, change it through the AI Architect, and approve it.

| Step | Expected time |
|---|---|
| Open the finished example | seconds |
| New system design | about 7 minutes (measured once) |
| Question to the AI Architect | under a minute |
| New engineering plan | 10 minutes or more |
| Publishing about 110 work items | to be measured on a real site |

AI steps are slow because of the provider's per-minute limit. The screen shows the real stage and waiting time.

## Publish to Jira

1. Search for and select a project. Use a **test project**: the example creates 111 or 112 work items.
2. Check the preview: work types, hierarchy, counts, documents and warnings. Nothing has been created yet.
3. Select **Publish**. Keep the page open; if you close it, publishing pauses and continues when you return.
4. Use **Open Initiative**, **Open Jira Backlog** or **View Published Work Items**.

Publishing the same plan to the same project again never creates duplicates.

### Supported Jira configurations

| Your project | What TraceForge does |
|---|---|
| Initiative directly above Epic | Uses it |
| Levels between Initiative and Epic (for example Feature) | Adds one item per level so that parents are valid |
| No Initiative | Starts at Epics; documents are attached to the first Epic |
| No Bug or Subtask type | Uses Task with a label, connected by a link |
| Story points missing on the create form | Sets them through the Scrum board, and writes them in the description |
| Another mandatory field | Tells you which one before anything is created |

## Troubleshooting

| Message | What to do |
|---|---|
| No projects in the list | You need the "Create work items" permission in at least one project |
| Publishing is not finished | Select **Resume Publishing**; only missing items are added |
| AI Paused, daily limit reached | Use the finished example, or try again later |
| Waiting for the rate limit | Nothing to do; it continues by itself |

## Limits

- Projects are private to the person who created them.
- Changes to a plan are not synchronised to work items that already exist. A newer plan version is published as a separate set, after a warning.
- TraceForge creates no sprints, dates or assignees.
