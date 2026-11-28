# png-squeeze entry

A lossless PNG re-encoder, written for the make.fun **png-squeeze-01**
bounty ("Squeeze screenshots into the smallest PNG", run of 27 November
2026). It reads 1280x720 RGBA screenshots and writes the smallest valid
PNG it can for each, using Node's built-in modules only.

How it works, per image:

- **Colour reduction first**: a palette (with three index orderings,
  including a scan-order follower ordering) when the image has at most
  256 colours, grey / grey+alpha when it is grey, RGB when opaque, and a
  tRNS key when a single fully transparent value is in use.
- **Filter plans**: fixed filters plus minimum-sum, fewest-pairs and
  minimum-entropy per-row heuristics, screened with zlib, and an
  entropy-refined plan that re-picks each row's filter under a global
  byte-frequency model.
- **A built-in optimal-parse deflate**: hash-chain match finding with
  screenshot-aware probes (runs, the pixel to the left, the pixel above),
  a dynamic-programming parse driven by an iterated Huffman cost model,
  and recursive block splitting with per-block dynamic or fixed Huffman
  tables (package-merge code lengths). Node's zlib at level 9 runs as a
  floor and the smaller result wins.

Every choice is a fixed function of the input bytes — no clock, no
randomness — so repeated runs are byte-identical.
