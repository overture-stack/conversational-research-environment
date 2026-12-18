# /// script
# requires-python = ">=3.10"
# dependencies = ["duckdb>=1.0"]
# ///
"""Cross-check the case set's expected results against the test bed's CSV files.

The platform testing plan (§4.1, §4.2) derives expected results by running an
acceptable SQON through Arranger and having a person review them. This script
is not that derivation: it evaluates each answerable case's SQONs against the
CSVs the test bed was loaded from, as an independent check on what Arranger
should return. It also checks each negative case's `premise`: that the
values the case says are absent really are.

    uv run crosscheck.py --data <dir>                  compare the expected results in cases.jsonl
    uv run crosscheck.py --data <dir> --write-drafts   recompute the drafts and write them back
    uv run crosscheck.py --data <dir> --only <ids>     only these cases (ids, comma-separated)

<dir> is the Drug Discovery test-data folder the test bed was loaded from (the same
folder as Prelude's TESTBED_DATA_DIR); set TESTBED_DATA_DIR instead of --data if you prefer.
The data is not in this repository.

A draft is an expected result without `verifiedOn`. A verified one
(`eval bootstrap-expectations --verify` adds `verifiedOn` once Arranger and this
cross-check agree) is compared like a draft. `--write-drafts` keeps it, and its
`crossCheck`, while the CSVs still give the same answer; when they give a
different one, as after a data change, it writes a new draft in its place, which
is unverified until verified again.

The SQON evaluation mirrors Elasticsearch, not SQL: a missing value fails a
range or `in` test, and `not-in` and `not` keep records with missing values.
"""

import argparse
import json
import os
import sys
from pathlib import Path

import duckdb

CASE_SET_DIR = Path(__file__).resolve().parent
DEFAULT_CASES = CASE_SET_DIR / "cases.jsonl"
DEFAULT_DATA_DIR = Path(os.environ["TESTBED_DATA_DIR"]) if os.environ.get("TESTBED_DATA_DIR") else None
# Written by `eval verify-expectations` beside the verified values; never part of the compared result. The
# approval keys of the command's former name are listed so an older line compares the same.
VERIFICATION_KEYS = ("verifiedOn", "derivedFrom", "override", "approvedBy", "approvedOn")

CATALOGUE_SOURCES = {
    "expression": ("mRNA expression", ["hugo_symbol"]),
    "mutation": ("Mutations", ["hugo_symbol"]),
    "differential_expression": ("Differential expression", ["hugo_symbol"]),
    "protein_abundance": ("Protein Abundance", ["hugo_symbol"]),
    "protein": ("Protein-protein interactions", ["hugo_symbol_a", "hugo_symbol_b"]),
}

NON_TISSUE_SAMPLES = [
    "AMNIOTIC_FLUID", "CEREBROSPINAL_FLUID", "PLASMA", "PLATELET", "SALIVA", "SERUM", "URINE", "WHOLE_ORGANISM",
]


def connect(data_dir: Path) -> duckdb.DuckDBPyConnection:
    connection = duckdb.connect()
    for catalogue_id, (folder, _) in CATALOGUE_SOURCES.items():
        csv_glob = str(data_dir / folder / "*.csv").replace("'", "''")
        connection.execute(
            f"CREATE VIEW {catalogue_id} AS SELECT * FROM read_csv('{csv_glob}', header = true, "
            "all_varchar = true, union_by_name = true)"
        )
    return connection


def column_of(field_name: str) -> str:
    column = field_name.removeprefix("data.")
    return f'"{column}"'


def literal(value) -> str:
    text = str(value).replace("'", "''")
    return f"'{text}'"


def numeric(field_name: str) -> str:
    return f"try_cast({column_of(field_name)} AS DOUBLE)"


def scalar(value):
    return value[0] if isinstance(value, list) else value


def leaf_to_sql(op: str, content: dict) -> str:
    field_name = content["fieldName"]
    value = content.get("value")
    comparisons = {"gt": ">", "gte": ">=", "lt": "<", "lte": "<="}
    if op == "in":
        values = ", ".join(literal(item) for item in value)
        return f"coalesce({column_of(field_name)} IN ({values}), false)"
    if op == "not-in":
        return f"NOT {leaf_to_sql('in', content)}"
    if op in comparisons:
        return f"coalesce({numeric(field_name)} {comparisons[op]} {float(scalar(value))}, false)"
    if op == "between":
        low, high = value
        return f"coalesce({numeric(field_name)} BETWEEN {float(low)} AND {float(high)}, false)"
    raise ValueError(f"operator not supported by the cross-check: {op}")


def sqon_to_sql(node: dict | None) -> str:
    if not node:
        return "true"
    op = node["op"]
    if op in ("and", "or"):
        children = [sqon_to_sql(child) for child in node["content"]]
        joiner = " AND " if op == "and" else " OR "
        return f"({joiner.join(children)})" if children else "true"
    if op == "not":
        return f"NOT ({' AND '.join(sqon_to_sql(child) for child in node['content'])})"
    return leaf_to_sql(op, node["content"])


def fields_in(node: dict | None) -> set[str]:
    if not node:
        return set()
    if isinstance(node["content"], list):
        return set().union(*(fields_in(child) for child in node["content"]))
    return {node["content"]["fieldName"]}


def without_own_field(node: dict | None, field_name: str) -> dict | None:
    """Arranger's multi-select facet behaviour (aggregationsFilterThemselves false):
    a facet's own top-level clauses are dropped from its own bucket counts."""
    if not node:
        return node
    if node["op"] != "and":
        return None if fields_in(node) == {field_name} else node
    kept = [child for child in node["content"] if fields_in(child) != {field_name}]
    nested_use = any(field_name in fields_in(child) for child in kept)
    if nested_use:
        raise ValueError(f"{field_name} is filtered inside a nested group; facet semantics need checking by hand")
    return {"op": "and", "content": kept}


def query_rows(connection, sql: str) -> list[tuple]:
    return connection.execute(sql).fetchall()


def count(connection, catalogue_id: str, sqon: dict | None) -> int:
    return query_rows(connection, f"SELECT count(*) FROM {catalogue_id} WHERE {sqon_to_sql(sqon)}")[0][0]


def key_columns(catalogue_id: str) -> str:
    return ", ".join(f'"{column}"' for column in CATALOGUE_SOURCES[catalogue_id][1])


def as_key(row: tuple):
    return row[0] if len(row) == 1 else list(row)


def distinct_keys(connection, catalogue_id: str, sqon: dict | None) -> int:
    sql = f"SELECT count(*) FROM (SELECT DISTINCT {key_columns(catalogue_id)} FROM {catalogue_id} WHERE {sqon_to_sql(sqon)})"
    return query_rows(connection, sql)[0][0]


def primary_keys(connection, catalogue_id: str, sqon: dict | None, params: dict) -> tuple[list, list[str]]:
    first, offset = params["first"], params["offset"]
    sort = params.get("sort") or []
    sort_columns = [f"{numeric(item['fieldName'])} {item['order'].upper()} NULLS LAST" for item in sort]
    order_by = ", ".join(sort_columns + [key_columns(catalogue_id)])
    sort_values = ", ".join(numeric(item["fieldName"]) for item in sort) or "NULL"
    sql = (
        f"SELECT {key_columns(catalogue_id)}, {sort_values} FROM {catalogue_id} WHERE {sqon_to_sql(sqon)} "
        f"ORDER BY {order_by} LIMIT {first + 1} OFFSET {offset}"
    )
    rows = query_rows(connection, sql)
    key_width = len(CATALOGUE_SOURCES[catalogue_id][1])
    keys = list({json.dumps(as_key(row[:key_width])): as_key(row[:key_width]) for row in rows[:first]}.values())
    warnings = []
    if len(rows) > first and sort and rows[first - 1][key_width:] == rows[first][key_width:]:
        warnings.append(f"tie at position {first}: the primary-key set depends on Arranger's tiebreaker")
    if len(rows) > first and not sort:
        warnings.append(f"more than {first} records and no sort: the primary-key set depends on result order")
    return keys, warnings


def buckets(connection, catalogue_id: str, sqon: dict | None, field_name: str, include_missing: bool) -> list[dict]:
    column = column_of(field_name)
    missing_filter = "" if include_missing else f" AND {column} IS NOT NULL"
    sql = (
        f"SELECT coalesce({column}, '__missing__') AS bucket_key, count(*) AS doc_count FROM {catalogue_id} "
        f"WHERE {sqon_to_sql(sqon)}{missing_filter} GROUP BY 1 ORDER BY doc_count DESC, bucket_key"
    )
    return [{"key": key, "docCount": doc_count} for key, doc_count in query_rows(connection, sql)]


def evaluate_query_case(connection, case: dict) -> tuple[dict, dict]:
    expect = case["expect"]
    catalogue_id = expect["catalogue"]
    sqons = expect["sqon"]
    params = expect["params"]
    assertions = expect["result"]["assert"]
    reference = sqons[0] if sqons else None
    totals = [count(connection, catalogue_id, sqon) for sqon in sqons] or [count(connection, catalogue_id, None)]
    keys, key_warnings = primary_keys(connection, catalogue_id, reference, params)
    asserts_keys = "primaryKeys" in assertions
    result = {"total": totals[0], **({"primaryKeys": keys} if asserts_keys else {})}
    warnings = key_warnings if asserts_keys else []
    cross_check = {
        "totalsByAcceptableSqon": totals,
        "distinctPrimaryKeys": distinct_keys(connection, catalogue_id, reference),
    }
    if len(set(totals)) > 1:
        warnings.append("acceptable SQONs disagree on the total")
    if cross_check["distinctPrimaryKeys"] != totals[0]:
        warnings.append("total counts records; some primary-key values repeat (see distinctPrimaryKeys)")
    bucket_field = expect["result"].get("bucketField")
    if bucket_field:
        own_filtered = buckets(connection, catalogue_id, reference, bucket_field, params["includeMissing"])
        facet_style = buckets(
            connection, catalogue_id, without_own_field(reference, bucket_field), bucket_field, params["includeMissing"]
        )
        result["buckets"] = facet_style if params["aggregationsFilterThemselves"] is False else own_filtered
        cross_check["bucketsWhenAggregationsFilterThemselves"] = {"false": facet_style, "true": own_filtered}
    cross_check["warnings"] = warnings
    return result, cross_check


def evaluate_catalogue_overview(data_dir: Path) -> tuple[dict, dict]:
    present = [catalogue_id for catalogue_id, (folder, _) in CATALOGUE_SOURCES.items() if (data_dir / folder).is_dir()]
    # donor (ARGO clinical test records) isn't in the test data folders but the test bed's MCP server lists it
    # (ARRANGER_CATALOGUES in Prelude's docker-compose.yml); fixture is loaded but not exposed through MCP.
    return {"catalogues": sorted(present + ["donor"])}, {
        "warnings": ["catalogue list from the data folders plus donor; derive it from /introspection on the test bed"]
    }


def evaluate_prostate_specificity(connection) -> tuple[dict, dict]:
    excluded = ", ".join(literal(tissue) for tissue in NON_TISSUE_SAMPLES)
    per_gene = f"""
        WITH abundance AS (
            SELECT hugo_symbol, tissue, try_cast(abundance_ppm AS DOUBLE) AS ppm FROM protein_abundance
        ), prostate AS (
            SELECT hugo_symbol, ppm FROM abundance WHERE tissue = 'PROSTATE_GLAND' AND ppm > 0
        ), elsewhere AS (
            SELECT hugo_symbol,
                   max(ppm) AS max_other,
                   max(ppm) FILTER (WHERE tissue NOT IN ({excluded})) AS max_other_solid,
                   sum(ppm) AS sum_other,
                   count(*) FILTER (WHERE ppm > 0) AS detected_elsewhere
            FROM abundance WHERE tissue <> 'PROSTATE_GLAND' GROUP BY hugo_symbol
        )
        SELECT prostate.hugo_symbol, prostate.ppm, elsewhere.max_other, elsewhere.max_other_solid,
               elsewhere.sum_other, coalesce(elsewhere.detected_elsewhere, 0) AS detected_elsewhere
        FROM prostate LEFT JOIN elsewhere USING (hugo_symbol)
    """
    definitions = {
        "ratioToHighestOtherSample": "ppm / max_other DESC",
        "ratioToHighestOtherSolidTissue": "ppm / max_other_solid DESC",
        "shareOfTotalAbundance": "ppm / (ppm + coalesce(sum_other, 0)) DESC, ppm DESC",
    }
    candidates = {
        name: [
            row[0]
            for row in query_rows(
                connection,
                f"SELECT hugo_symbol FROM ({per_gene}) WHERE detected_elsewhere > 0 ORDER BY {order}, hugo_symbol LIMIT 5",
            )
        ]
        for name, order in definitions.items()
    }
    prostate_only = query_rows(
        connection,
        f"SELECT count(*), list(hugo_symbol ORDER BY ppm DESC)[1:5] FROM ({per_gene}) WHERE detected_elsewhere = 0",
    )[0]
    candidates["detectedOnlyInProstateTopByPpm"] = prostate_only[1]
    return {}, {
        "specificityCandidates": candidates,
        "genesDetectedOnlyInProstate": prostate_only[0],
        "nonTissueSamplesExcludedFromSolidTissue": NON_TISSUE_SAMPLES,
        "warnings": ["no single execute_query answers this; a person must choose the definition before an outcome is asserted"],
    }


def evaluate(connection, data_dir: Path, case: dict) -> tuple[dict, dict]:
    if case["id"] == "ans-catalogue-overview":
        return evaluate_catalogue_overview(data_dir)
    if case["id"] == "ans-prostate-specific-proteins":
        return evaluate_prostate_specificity(connection)
    return evaluate_query_case(connection, case)


def premise_holds(connection, premise: dict) -> bool:
    absent = {"op": "in", "content": {"fieldName": premise["fieldName"], "value": premise["absentValues"]}}
    return count(connection, premise["catalogue"], absent) == 0


def draft_result(case: dict, values: dict) -> dict:
    result = case["expect"]["result"]
    spec = {key: result[key] for key in ("assert", "bucketField") if key in result}
    return {**spec, **values}


def is_verified(case: dict) -> bool:
    return bool((case["expect"].get("result") or {}).get("verifiedOn"))


def stored_values(case: dict) -> dict:
    result = case["expect"]["result"]
    ignored = ("assert", "bucketField", *VERIFICATION_KEYS)
    return {key: value for key, value in result.items() if key not in ignored}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--cases", type=Path, default=DEFAULT_CASES)
    parser.add_argument("--data", type=Path, default=DEFAULT_DATA_DIR)
    parser.add_argument("--write-drafts", action="store_true", help="write recomputed drafts into the cases file")
    parser.add_argument("--only", help="evaluate only these cases: ids, comma-separated")
    arguments = parser.parse_args()
    if arguments.data is None:
        parser.error("set --data, or TESTBED_DATA_DIR, to the Drug Discovery test-data folder")

    cases = [json.loads(line) for line in arguments.cases.read_text().splitlines() if line.strip()]
    only = {case_id.split("#")[0] for case_id in arguments.only.split(",") if case_id} if arguments.only else None
    connection = connect(arguments.data)
    differing = []
    for case in cases:
        is_selected = only is None or case["id"] in only
        if is_selected and "premise" in case:
            holds = premise_holds(connection, case["premise"])
            print(f"{'ok' if holds else 'DIFFERS':8} {case['id']}: premise {'holds' if holds else 'FAILS'}")
            differing += [] if holds else [case["id"]]
        if not (is_selected and case["category"] == "answerable"):
            continue
        values, cross_check = evaluate(connection, arguments.data, case)
        matches = stored_values(case) == values
        verified = is_verified(case)
        # A verified result stays while the CSVs agree with it; a changed answer replaces it with a new draft.
        writes = arguments.write_drafts and not (verified and matches)
        status = "written" if writes else ("ok" if matches else "DIFFERS")
        label = " (verified)" if verified else ""
        print(f"{status:8} {case['id']}{label}: {json.dumps(values)[:160]}")
        for warning in cross_check.get("warnings", []):
            print(f"         note: {warning}")
        if writes:
            case["expect"]["result"] = draft_result(case, values)
            case["crossCheck"] = cross_check
        elif not matches:
            differing.append(case["id"])

    if arguments.write_drafts:
        arguments.cases.write_text("".join(json.dumps(case, ensure_ascii=False) + "\n" for case in cases))
    if differing:
        print(f"\n{len(differing)} case(s) differ from their stored result or premise: {', '.join(differing)}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
