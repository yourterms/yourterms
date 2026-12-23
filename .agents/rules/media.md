---
description: "Choosing, optimizing and storing images, video and other visual assets."
paths:
  - "**/*.{jpg,jpeg,png,webp,avif,gif,svg,ico,icns,tif,tiff,heic,psd,ai,mp4,webm,mov}"
  - "**/pictures/**"
  - "**/images/**"
  - "**/assets/**"
---

# Visual assets

Keep the build reproducible from a clone. Every pushed revision of a picture adds to what others download, even if a later commit deletes it.

- Work in the checkout's ignored `.local/` for experiments, prototypes, comparison sheets and verification screenshots. Preserve original photography, generated masters and editable files in the private `~/.yourterms/archive/` outside the checkout. Keep large animations and videos in approved external storage. If no destination is approved, keep them private and report what still needs hosting.
- Compare alternatives locally before committing. Track only the selected, optimized build inputs. Prefer SVG for logos and icons. Let the build generate responsive variants. Keep a separate phone crop only when the composition needs one.
- Size images for their actual use, respecting the project's resolution requirements. Strip unnecessary metadata and compare at display size on phone and desktop. Preserve legible text, gradients and fine detail. Report any view you could not verify.
- Before pushing, fold draft revisions into the final change on your own unpublished branch. Leave shared history intact. Explain any binary over 1 MiB in the pull request, including why a smaller file would not do.

## Source image guidance

Aim for the first size. Above the second, explain the visual trade-off in the pull request. These are review guidelines in decimal units. The [binary checks](../../docs/harness-compatibility.md#the-git-hooks) measure the whole change separately.

| Use | Target | Explain above |
| --- | ---: | ---: |
| Full-screen opening | 500 KB | 1 MB |
| Phone opening | 250 KB | 500 KB |
| Article or section | 200 KB | 400 KB |
| Thumbnail | 50 KB | 100 KB |
| Product screenshot | 200 KB | 500 KB |
| Icon or logo | 10 KB | 50 KB |
