#!/usr/bin/env python3
"""Build the publication metadata used by the Research Explorer.

The source is a pipe-delimited publication export with the columns Authors,
Author_Information and Misc. Only records whose PMID occurs in the mapped
corpus are retained.

The output is a compact UTF-8 JSON object keyed by PMID. Each publication
contains ordered, deduplicated Authors and Affiliations arrays. Affiliation
author tags and email addresses are removed from the public metadata.

This script does not modify the corpus, coordinates or clustering results.

Usage:
    python3 scripts/build_publication_metadata.py /path/to/compendium.txt
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import sys
import tempfile
from pathlib import Path
from typing import Iterable


# ---------------------------------------------------------------------------
# Configuration and input format
# ---------------------------------------------------------------------------

PROJECT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_CORPUS = PROJECT_ROOT / "site" / "data" / "corpus.json"
DEFAULT_OUTPUT = PROJECT_ROOT / "site" / "data" / "publication_metadata.json"

REQUIRED_COLUMNS = {"Authors", "Author_Information", "Misc"}
SOURCE_DELIMITER = "|"

PMID_PATTERN = re.compile(r"PMID:\s*(\d+)")
AFFILIATION_SEPARATOR = re.compile(r"\s*\|\s*(?=\[)")
AUTHOR_TAG_PATTERN = re.compile(r"^\s*\[[^\]]+\]\s*")
EMAIL_PATTERN = re.compile(r"[\w.+%-]+@[\w.-]+\.[A-Za-z]{2,}")

MetadataEntry = dict[str, list[str]]
PublicationMetadata = dict[str, MetadataEntry]


# ---------------------------------------------------------------------------
# Corpus and bibliographic record parsing
# ---------------------------------------------------------------------------

def configure_csv_field_limit() -> None:
    """Allow long bibliographic fields within the platform's supported limit."""
    limit = sys.maxsize
    while True:
        try:
            csv.field_size_limit(limit)
            return
        except OverflowError:
            # Some platforms expose a smaller C integer range to csv.
            limit //= 10


def load_mapped_pmids(corpus_path: Path) -> set[str]:
    """Read the publication identifiers present in the mapped corpus."""
    with corpus_path.open(encoding="utf-8") as handle:
        corpus = json.load(handle)

    if not isinstance(corpus, dict) or not isinstance(corpus.get("docs"), list):
        raise ValueError("The corpus must contain a 'docs' array.")

    return {str(record["PMID"]) for record in corpus["docs"]}


def unique(values: Iterable[str]) -> list[str]:
    """Remove repeated values while retaining their first occurrence."""
    return list(dict.fromkeys(values))


def parse_authors(value: str) -> list[str]:
    """Extract comma-separated author signatures in their original order."""
    authors = (author.strip() for author in value.split(","))
    return [author for author in authors if author and author != "N/A"]


def clean_affiliation(text: str) -> str:
    """Remove leading author tags and email addresses from an affiliation."""
    text = AUTHOR_TAG_PATTERN.sub("", text)
    text = EMAIL_PATTERN.sub("", text)
    return text.strip(" ;")


def parse_affiliations(value: str) -> list[str]:
    """Extract affiliation entries separated by pipe-delimited author tags."""
    affiliations = (
        clean_affiliation(item)
        for item in AFFILIATION_SEPARATOR.split(value)
    )
    return [
        affiliation
        for affiliation in affiliations
        if affiliation and affiliation != "N/A"
    ]


def extract_metadata(
    source_path: Path,
    mapped_pmids: set[str],
) -> tuple[PublicationMetadata, int]:
    """Collect metadata for mapped PMIDs and return the source record count.

    Repeated source records for the same PMID are merged without changing the
    order of authors or affiliations. Unmapped records and records without a
    recognizable PMID are excluded.
    """
    configure_csv_field_limit()
    metadata: PublicationMetadata = {}
    total_rows = 0

    with source_path.open(encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle, delimiter=SOURCE_DELIMITER)

        missing_columns = REQUIRED_COLUMNS.difference(reader.fieldnames or [])
        if missing_columns:
            columns = ", ".join(sorted(missing_columns))
            raise ValueError(f"Missing required source columns: {columns}")

        for row in reader:
            total_rows += 1
            match = PMID_PATTERN.search(row.get("Misc") or "")
            if not match:
                continue

            pmid = match.group(1)
            if pmid not in mapped_pmids:
                continue

            authors = parse_authors(row.get("Authors") or "")
            affiliations = parse_affiliations(
                row.get("Author_Information") or ""
            )

            entry = metadata.setdefault(
                pmid,
                {"Authors": [], "Affiliations": []},
            )
            entry["Authors"] = unique(entry["Authors"] + authors)
            entry["Affiliations"] = unique(
                entry["Affiliations"] + affiliations
            )

    return metadata, total_rows


# ---------------------------------------------------------------------------
# JSON export and quality-control reporting
# ---------------------------------------------------------------------------

def write_metadata(output_path: Path, metadata: PublicationMetadata) -> None:
    """Write compact JSON atomically to avoid incomplete output files."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    temporary_path: Path | None = None

    try:
        # Keep the temporary file in the destination directory so replacement
        # takes place on the same filesystem.
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=output_path.parent,
            prefix=f".{output_path.name}.",
            suffix=".tmp",
            delete=False,
        ) as handle:
            temporary_path = Path(handle.name)
            json.dump(
                metadata,
                handle,
                ensure_ascii=False,
                separators=(",", ":"),
            )

        temporary_path.replace(output_path)
    finally:
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)


def report_metadata(
    total_rows: int,
    mapped_pmids: set[str],
    metadata: PublicationMetadata,
    output_path: Path,
) -> None:
    """Report source coverage and availability of bibliographic metadata."""
    print("\nPUBLICATION METADATA REPORT")
    print("-" * 45)
    print(f"Source records: {total_rows}")
    print(f"Mapped publications: {len(mapped_pmids)}")
    print(f"Matched publications: {len(metadata)}")
    print(f"Unmatched publications: {len(mapped_pmids - metadata.keys())}")
    print(
        "Publications with authors:",
        sum(bool(entry["Authors"]) for entry in metadata.values()),
    )
    print(
        "Publications with affiliations:",
        sum(bool(entry["Affiliations"]) for entry in metadata.values()),
    )
    print(f"\nOutput: {output_path}")


# ---------------------------------------------------------------------------
# Command-line interface
# ---------------------------------------------------------------------------

def parse_arguments(argv: list[str] | None = None) -> argparse.Namespace:
    """Parse input and output paths with repository-relative defaults."""
    parser = argparse.ArgumentParser(
        description="Build author and affiliation metadata for mapped publications.",
    )
    parser.add_argument(
        "source",
        type=Path,
        help="Pipe-delimited source publication export.",
    )
    parser.add_argument(
        "--corpus",
        type=Path,
        default=DEFAULT_CORPUS,
        help="Mapped corpus JSON (default: site/data/corpus.json).",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_OUTPUT,
        help="Metadata JSON destination (default: site/data/publication_metadata.json).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    """Build the metadata, report coverage and return a process exit code."""
    args = parse_arguments(argv)

    try:
        if args.output.resolve() in {
            args.source.resolve(),
            args.corpus.resolve(),
        }:
            raise ValueError("The output must not overwrite an input file.")

        mapped_pmids = load_mapped_pmids(args.corpus)
        metadata, total_rows = extract_metadata(args.source, mapped_pmids)
        write_metadata(args.output, metadata)
        report_metadata(total_rows, mapped_pmids, metadata, args.output)
    except (OSError, ValueError, TypeError, KeyError, csv.Error) as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    sys.exit(main())