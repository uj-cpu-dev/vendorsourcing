# Schema tests

Runs every migration against a real PostgreSQL (PGlite, an actual Postgres
build) and exercises the coverage, budget and queue logic. No Docker, no
server, no credentials — `node schema.test.mjs` and you have an answer.

    npm install @electric-sql/pglite
    node schema.test.mjs

27 assertions. Notably it pins the two border markets from the real footprint
(Moorhead MN -> {MN,ND}, Texarkana TX -> {TX,AR}) and the priority-ordering
regression described in DAY1.md.
