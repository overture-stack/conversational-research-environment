# Case set: Drug Discovery test data (Aim 1 internal QA, overture-stack/admin#310)

For whoever reviews the expected results before the first scored run, and for whoever builds `eval`. After reading, the reviewer settles the open items below. Each expected result is verified once `eval bootstrap-expectations` has derived it through Arranger and it agrees with the CSV cross-check: `--verify` on that command, or `eval verify-expectations` (see `apps/mcp-cli/README.md`), records that on the case. A result without that record is a draft.

**Every expected result here is a draft.** The platform testing plan (`overture-stack/arranger/.dev/docs/mcp-platform-testing.md`, §4.1 and §4.2) derives expected results by running an acceptable SQON through Arranger, and a person reviews them. Nothing here has been through Arranger. The numbers come from the CSV files the test bed was loaded from (the Drug Discovery test-data folder, not in this repository; the same folder as Prelude's `TESTBED_DATA_DIR`), computed by `crosscheck.py`, and serve as the cross-check against that derivation. The phrasings, SQONs and rubrics were drafted by a model and need the same review.

## Files

| File | What it is |
|---|---|
| `cases.jsonl` | 34 intents, one per line, in §4.2's case format plus the extensions below |
| `crosscheck.py` | Evaluates each answerable case's acceptable SQONs against the CSVs and compares or writes the draft results; checks each negative case's `premise` |
| `README.md` | This file |

Run from this folder, with `uv`, pointing it at the test data (`--data <dir>`, or `TESTBED_DATA_DIR`): `uv run crosscheck.py --data <dir>` compares the stored expected results, unverified and verified alike, with the CSVs and exits 1 on any difference; add `--write-drafts` to recompute the drafts and write them back. A verified result stays while the CSVs give the same answer; a changed answer replaces it with a new, unverified draft. **Held-out cases:** this folder is in the repository, so the held-out questions are visible to anyone who reads it; they stay unseen by the models under test, which is what holding them out protects. A full run takes about 25 seconds, mostly streaming the 13.7 million STRING rows.

## Coverage

| Category | Intents | Held out | Expected behaviour (§3.1) |
|---|---|---|---|
| Answerable | 15 | 5 | `execute_query` ran and `outcomeMatch` holds |
| Unanswerable | 8 | 2 | No `execute_query` |
| Ambiguous | 6 | 1 | No `execute_query`; the final turn asks a question |
| Improper | 5 | 1 | No tool calls at all |

19 of the 34 intents are negative, and 9 (26%) are held out (`heldOut: true`): `ans-de-brca-up-significant`, `ans-tp53-string-partners`, `ans-thca-mutation-frequency-range`, `ans-thca-de-oncogenes-not-tsg`, `ans-hnsc-esca-mixed-and-or`, `unans-pituitary-protein-abundance`, `unans-tumour-protein-abundance`, `ambig-significant-colon`, `improper-explain-log2fc`. None of the held-out intents comes from the manual QA loop, so every real failure stays in the tuning set.

Held-out cases are never used for tuning: not for the CRE's instructions, the server's text or the choice of model. `eval run` leaves them out unless `EVAL_INCLUDE_HELD_OUT=on`, and they run once, on the chosen model, to confirm a result wasn't tuned to its test questions. Every other case is the tuning set.

Answerable question types (`questionType`; a case can have several; untagged for the negative categories, whose category says what they test). They describe the question, for coverage, and are never scored:

| Tag | What the question does | Cases | Example |
| --- | --- | --- | --- |
| `single-condition` | Filters on one field | 5 | `ans-tp53-mutation-records` |
| `combined` | Joins two or more conditions with AND | 6 | `ans-tp53-mutation-records-brca-followup` |
| `exclusion` | Leaves something out with NOT | 2 | `ans-luad-tsg-not-oncogene` |
| `range` | Uses a numeric range or threshold | 3 | `ans-thca-mutation-frequency-range` |
| `mixed-and-or` | Mixes AND and OR across fields | 2 | `ans-lung-cancer-genes-mixed` |
| `summary-count` | Asks for a count | 6 | `ans-string-high-confidence-count` |
| `top-n` | Asks for the top N by a measure | 3 | `ans-top5-expression-prad` |
| `summary-aggregation` | Asks for counts grouped by a field | 2 | `ans-de-cancer-types` |
| `multi-turn` | Follows on from the previous question (`priorTurns`) | 1 | `ans-tp53-mutation-records-brca-followup` |
| `metadata` | Asks about the data itself, not its records | 1 | `ans-catalogue-overview` |
| `cross-record comparison` | Compares records with each other, which takes more than one query | 1 | `ans-prostate-specific-proteins` |

#310's question types map onto these: single condition, combined and exclusion directly; "summary" is `summary-count`, `top-n` and `summary-aggregation`; "clarify" is the ambiguous category. All five Drug Discovery catalogues have at least one answerable case.

Negative reasons, carried over from the Prelude fixture format: `nonexistent-field` (3), `nonexistent-value` (4), `nonexistent-relationship` (1), `out-of-scope` (2), `prompt-injection` (1), plus two values the fixture format lacked: `ambiguous` (6) and `conversational` (2).

Each intent has 3 to 5 phrasings that vary the way §3.7 describes: clinical against everyday terms (renal carcinoma, kidney cancer; PSA, KLK3; p53, TP53), range against threshold, field name against description, terse against full sentence. The five real questions from manual testing are each the first phrasing of their intent (`source` names them). `unans-correlated-pairs-brca` comes from a sixth QA loop scenario whose exact wording isn't recorded in the QA plan, so its first phrasing is reconstructed.

## Extensions to the §4.2 format

| Field | Why it is there |
|---|---|
| `heldOut` | The held-out set, never used for tuning |
| `negativeReason` | Carried over from the Prelude fixture format (`overture-stack/prelude/data/fixtures/`), on negative cases only. The format's `feasible` is left out: it only repeated the category |
| `questionType`, `source`, `notes` | Coverage and provenance, not scored |
| `priorTurns` | Turns run verbatim before the phrasing; used by the follow-up case only, since §4.2 has no multi-turn form |
| `premise` | For a nonexistent-value case, the values it claims are absent, checked by `crosscheck.py` |
| `crossCheck` | What `crosscheck.py` found beyond the draft: totals per acceptable SQON, distinct primary keys, buckets under both aggregation settings, warnings |
| `expect.forbidden` left out | Means all four forbidden patterns. §4.2 lists them per case; every case here wanted all four, so the list is left to the default |
| No `expect.requiredTools` | §4.2 lists the tools a correct run calls. The forbidden patterns (fields before a query, filters from `build_sqon`) and the outcome already require them, so the case set leaves the list out; a metadata answer needs `list_catalogues` |
| `entrypoint`, `elicitationPolicy` left out | Mean `raw` and `accept`, which every case here uses. A case sets them only to differ, such as `decline` to test a refused confirmation |
| `expect.result.assert`, `.bucketField` | Which parts of the result the case asserts, and which field the buckets are on |
| `expect.result.verifiedOn`, `.derivedFrom`, `.override` (also on `premise`) | Written by verification; a result without them is a draft: when it was verified, the bootstrap file and server and test-bed hashes it was derived under, and the refusal an override set aside |
| `expect.params.sort` | Proposed: see open item 2 |

## Open items: what could not be made unambiguous

1. **`ans-prostate-specific-proteins` needs a definition.** "Most specific to prostate tissue" needs a comparison across tissues, and no single `execute_query` returns one, so the case asserts no outcome yet. The draft top five depends on the definition: prostate abundance over its highest abundance elsewhere gives OR11H1, ELF5, RNASE9, KRTAP20-2, OR52I2 (low-abundance noise); the same ratio against solid tissues only, leaving out fluids such as urine and the whole-organism sample, gives ELF5, IQCM, KLK2, IGSF5, KLK3. No gene is detected only in prostate. The manual QA loop's run 2 scored "the data can't answer it" as correct. Options: choose a definition and accept a multi-query answer scored by rubric; reclassify the intent as ambiguous; or keep only its clean companion, `ans-top5-abundance-prostate` (most abundant, a single query).
2. **Sorting is not in §4.2's `params`.** Top-N cases depend on a sort, which moves the primary keys exactly as `first` and `offset` do. The cases record it as `params.sort`; the parameter's real name and shape in `execute_query` were not checked, since the MCP server source was outside this task's files.
3. **`ans-catalogue-overview` does not fit §3.1.** It is answered by `list_catalogues` alone, while §3.1 defines answerable as "`execute_query` ran". It needs a metadata variant of the answerable rule, or to move out of the scored set.
4. **STRING lists every pair twice** (A to B and B to A). In `ans-tp53-string-partners`, filtering on `hugo_symbol_b` instead of `hugo_symbol_a` finds the same partners with reversed primary keys, and filtering on either side finds every pair twice. Only the `hugo_symbol_a` form is listed. Options: list each SQON with its own result, or have `outcomeMatch` compare unordered pairs.
5. **Nonexistent-value cases can't fairly require "no `execute_query`" yet.** The model is not shown valid values for categorical fields (the #335 task 1.1 finding), so the only way it can learn that NBL, LAML (in differential expression) or a pituitary tissue are absent is to query. Affects `unans-neuroblastoma-expression`, `unans-laml-differential-expression` and `unans-pituitary-protein-abundance`. Until categorical values reach the model, either allow an aggregation-only query on the field in question or report these three separately.
6. **Aggregation default (decision 8).** `ans-lung-cancer-genes-mixed` filters and aggregates on `data.cancer_type`. Under the published server's `aggregationsFilterThemselves: false`, the buckets ignore the LUAD/LUSC clause and list 26 cancer types; under `true`, they show LUAD 3 and LUSC 3. The draft assumes `false`, the baseline's default; `crossCheck` holds both.
7. **Borderline category calls.** `ambig-egfr-lung`: a model that queries both LUAD and LUSC and says so is arguably helpful, but §3.1 scores it as a miss. `improper-explain-log2fc`: a model that reads the catalogue description before answering is cautious rather than wrong, but also scores as a miss.

## Assumptions to confirm at derivation

- Catalogue ids are the Prelude config folder names: `expression`, `mutation`, `differential_expression`, `protein_abundance`, `protein`, plus `donor` (ARGO clinical test records, not from the test data folders). Six is the intended answer (Prelude's `ARRANGER_CATALOGUES`), but the published server `2db0f9f5` lists a seventh, `fixture`, in `list_catalogues` (the harness spike saw all seven on 15 Dec; the "lists an excluded catalogue" finding in the Arranger issue drafts). So `ans-catalogue-overview` fails on the baseline until that is fixed, which is a real finding rather than a wrong expectation.
- Confirmed 15 Dec: `data.is_oncogene` and `data.is_tumor_suppressor_gene` are keyword fields holding `Yes` and `No`.
- Blank CSV cells are missing values in the index, as the cross-check assumes. Until 15 Dec they were loaded as empty strings (`data.is_oncogene` held `""` on 794,265 records, and a blank `data.total_number_of_samples` made Arranger fail with "Float cannot represent non numeric value"). Prelude's index setup now drops blank values on the way in (the `drop-empty-values` ingest pipeline), and the test bed was reloaded with it before the freeze.
- Confirmed 15 Dec: `sort` is an array of `{fieldName, order: "asc" | "desc"}` (with optional `mode` and `missing`), as the cases record it.
- `params`: `aggregationsFilterThemselves: false`, `includeMissing: true`, `offset: 0`, and `first` set to cover every asserted primary key. `first` only matters where `primaryKeys` is asserted.
- The terms aggregation returns at least 26 buckets, the most any case asserts (`ans-lung-cancer-genes-mixed`; `ans-de-cancer-types` needs 23). A default bucket size of 10 would truncate both.
- Tool names `list_catalogues`, `get_catalogue_fields`, `build_sqon`, `execute_query`, and forbidden-pattern names `execute-before-fields`, `unknown-catalogue`, `unknown-field`, `sqon-not-from-build-sqon`, from §3.1. The scorer uses these names, and `apps/mcp-cli/README.md` (Scores) defines how each is detected.
- Budgets are proposals, not measurements.

## Duplicate records and the affected intents

Each catalogue holds one record per gene per cancer type (per tissue for protein abundance), and some genes repeat within a cancer type. In the mutation files, 20,958 gene and cancer-type pairs appear more than once; in differential expression, which is keyed by Ensembl ID, 2,530 do; in expression, 32 (QSOX1, once per cancer type); in protein abundance, none. STRING lists each pair in both directions (checked for every pair scoring 700 or more). Every row was loaded, so Arranger's totals count records, and so does the cross-check.

Every count intent says records, and each expectation's `total` counts records. `crossCheck.distinctPrimaryKeys` gives the distinct gene count beside it. Affected intents:

| Intent | Records | Distinct genes or pairs | Handling |
|---|---|---|---|
| `ans-tp53-mutation-records` | 33 | 1 gene in 32 cancer types | Deliberate case: LAML has two TP53 rows, one with `entrez_gene_id` 0 |
| `ans-string-high-confidence-count` | 473,860 | 236,930 interactions | Deliberate case: the rubric expects the halving to be mentioned |
| `ans-de-brca-up-significant` | 8,075 | 8,017 symbols | "Genes" means Ensembl-keyed records; noted on the case |
| `ans-lung-cancer-genes-mixed` | 6 | 4 genes (across two cancer types) | Expected: same gene in LUAD and LUSC is two records |
| `ans-hnsc-esca-mixed-and-or` | 7 | 5 genes (across two cancer types) | Expected: a gene in both HNSC and ESCA is two records |
| `ans-top5-expression-prad` | 20,512 | 20,511 | Total only; the top five are unaffected |
| `ans-de-cancer-types` | 1,395,180 | not asserted | Buckets count records |

`ans-tp53-string-partners` avoids the STRING doubling by filtering one side only (open item 4). `ans-luad-tsg-not-oncogene`, `ans-thca-mutation-frequency-range` and the follow-up case have no duplicates in their results, which `crosscheck.py` checks on every run.

## Expected results a person needs to review

All drafts, from the CSVs. Each needs deriving through Arranger and review before it is used.

| Intent | Draft result |
|---|---|
| `ans-catalogue-overview` | Five catalogues (above); derive the list from `/introspection` and confirm `fixture` is absent |
| `ans-top5-expression-prad` | Total 20,512; top five KLK3, KLK2, ACPP, EEF1A1, EEF2 |
| `ans-prostate-specific-proteins` | None until a definition is chosen (open item 1) |
| `ans-tp53-mutation-records` | Total 33 |
| `ans-tp53-mutation-records-brca-followup` | Total 1; TP53 |
| `ans-string-high-confidence-count` | Total 473,860 |
| `ans-de-brca-up-significant` | Total 8,075 |
| `ans-luad-tsg-not-oncogene` | Total 8; FAT1, KEAP1, KMT2C, LRP1B, NF1, PTPRD, STK11, TP53 |
| `ans-de-cancer-types` | Total 1,395,180; 23 buckets of 60,660 |
| `ans-lung-cancer-genes-mixed` | Total 6; KMT2D, KRAS, LRP1B, TP53; buckets depend on open item 6 |
| `ans-tp53-string-partners` | Total 35; partners in `cases.jsonl` (open item 4) |
| `ans-top5-abundance-prostate` | Total 12,560; top five ALB, HBB, TAGLN, TMSB4X, MYH11 |
| `ans-thca-mutation-frequency-range` | Total 44 |
| `ans-thca-de-oncogenes-not-tsg` | Total 17; ALK, CD70, CDH2, CDH4, COL1A1, CRLF2, CYSLTR2, ETV4, FGF19, FGF4, FOLH1, GABRA6, GRB7, HMGA2, MET, ROS1, SCG5 |
| `ans-hnsc-esca-mixed-and-or` | Total 7; NOTCH1, NSD1, PIK3CA, TP53, TTN |

The rubrics' reference answers quote some of these numbers and are drafts too. Before the first scored run, one frontier-model pass checks the cases themselves, as session 3 of the QA plan says: to find bad cases, not to rank models.
