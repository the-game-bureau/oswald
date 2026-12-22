# oswald
Oswald's Diary - Follow the diary. Unravel the conspiracy.

## Book links (QR codes and printed URLs)

Every QR code and printed link in the book points at **our** site, never straight at a
video or a third-party page, so a dead link can be fixed without reprinting:

    oswaldsdiary.com/link/<name>   ->  forwarded to whatever links.json says

- The table is `links.json`. Change a destination by editing its `"to"` and committing.
- Add a link by adding a new name (lowercase letters, numbers, dashes).
- `link/index.html` and `404.html` both run `link/go.js`, so these all work, in any case:
  `/link/garrison`, `/l/garrison`, `/garrison`, `/link?garrison`.
- QR puzzle codes use the short uppercase form `HTTPS://OSWALDSDIARY.COM/L/<NAME>`,
  which keeps the code at 25x25 blocks.
- A real page with the same path (an answer page, say) always wins over the table.
- Unknown names show "Nothing here." in the diary's voice.

## Start page (where the book is sold)

`start/index.html` is oswaldsdiary.com/start, opened by the Start button on the home page.
To open sales, put the checkout address in the first `data-checkout=""`; both Buy buttons then
go live. Until then they say "Coming soon". Never commit the book files here: this repo is public.
