# Pricing (pay per event)

| Event | Price | Charged when |
|---|---|---|
| `transcript` (primary) | $0.00065 | A row with `found: true` is saved (`Actor.pushData(row, 'transcript')`). |
| `apify-actor-start` | $0.0001 | Automatically by Apify at the start of every run, one per GB of memory. Don't charge it in code. |

Do not add Apify's synthetic `apify-default-dataset-item` event: it would charge every row a second time, and the free rows (no captions, errors, notes) must stay free.

## Why these prices (measured 2026-11-15, plan prices: residential proxy $8/GB, compute $0.20/CU)

- Only YouTube's `player` call needs a residential IP. With the field mask (`X-Goog-FieldMask: playabilityStatus.status,playabilityStatus.reason,videoDetails,captions`) it is 1.5 to 3.6 KB instead of 53 to 105 KB.
- Caption files are signed URLs that work from any IP, so they're downloaded without a proxy (datacenter proxy as the fallback). Their size (8 to 80 KB) never touches residential traffic, so cost doesn't grow with video length.
- Local test, 23 videos plus a channel, a playlist and a search listing, 2 bot checks retried: **242 KB residential = $0.00194, about $0.00009 per transcript**.
- Compute at 256 MB: about $0.00002 per transcript in bulk; a one-video run costs about $0.00015 to $0.0002 in total, which the start event covers.
- Total cost about $0.00012 per transcript. We keep 80% of $0.00065 = $0.00052, so about $0.0004 profit each. Costs would have to more than quadruple before a transcript loses money.
- Price set by the user on 2026-11-15 ($0.65 per 1,000; I had proposed $0.30): "we don't have to go that lower and we still need to be profitable".
- Plan cap: 10 GB of residential traffic a month, about 1 million transcripts at the measured rate.

## Market at launch (Store, 2026-11-15)

johnvc/YoutubeTranscripts 6,862 users a month at $0.00275 a video plus $0.003 for metadata; codepoetry $0.001; dami_studio $0.0004. supreme_coder ("$0.7 per 1k") 1,695 users. At $0.65 per 1,000 this is about a quarter of the leader's price, with video details included.
