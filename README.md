# Unikum image grabber

This script opens a real browser, lets you complete the BankID login manually, and then downloads image files from either the current Unikum blog post or all posts from the main list page.

## Setup

```bash
npm install
npx playwright install chromium
```

## Usage

```bash
npm run download
```

Flow:

1. A Chromium window opens.
2. Log in to Unikum manually.
3. Either open one specific daycare post so the URL contains `#/blogpost/<id>`, or stay on the main list page.
4. Press Enter in the terminal.
5. If you are on a single post, the script downloads that post.
6. If you are on the list page, the script downloads all posts that have not already been downloaded or have changed since the last run.
7. You can also type `all` to force list-page bulk mode explicitly.
8. Type `q` in the terminal when you want to stop.

Notes:

- The browser profile is stored in `.playwright-profile/`, and the last visited page is stored in `.session.json`.
- The script does not close after one download. You can keep navigating and download multiple posts in one run.
- A `manifest.json` file is written next to each downloaded post folder.
- A `summary.txt` and `post.txt` file are written for each post so the weekly text summary is saved alongside the images.
- Downloaded posts are tracked in `downloads/download-registry.json` using the blog id and last-edited timestamp.
- Posts are split into `downloads/tage-specific/` and `downloads/class-updates/`.
- Weekly class updates use an inferred date based on the week number in the title, instead of the later bulk-publish date from Unikum.
- If a post has no images, the script still saves its text summary and tracking metadata.
- Each image also gets an Immich-compatible sidecar file named like `photo.jpg.xmp`.
- The sidecar stores description, approximate capture date, and GPS coordinates for the preschool.
- The image file modification time is also set to the same approximate timestamp.
- Filenames now include the post date, child name, post title, sequence number, and caption slug when available.