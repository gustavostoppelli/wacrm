"use client"

import { useTranslations } from "next-intl"
import { Tag } from "lucide-react"
import type { TagReportRow } from "@/lib/dashboard/types"
import { formatCurrencyShort } from "@/lib/currency"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { EmptyState } from "./empty-state"
import { Skeleton } from "./skeleton"

interface TagsReportTableProps {
  rows: TagReportRow[] | null
  loading: boolean
  currency: string
}

/** Deals grouped by tag (e.g. product, service or interest). A deal with two tags counts
 *  under both; deals without a tag fall into a "no tag" row. */
export function TagsReportTable({ rows, loading, currency }: TagsReportTableProps) {
  const t = useTranslations("Reports.tags")

  return (
    <section className="rounded-xl border border-border bg-card">
      <header className="border-b border-border px-5 py-4">
        <h2 className="text-sm font-semibold text-foreground">{t("title")}</h2>
        <p className="mt-0.5 text-xs text-muted-foreground">{t("description")}</p>
      </header>

      {loading || !rows ? (
        <div className="p-5">
          <Skeleton className="h-32 w-full" />
        </div>
      ) : rows.length === 0 ? (
        <div className="p-5">
          <EmptyState icon={Tag} title={t("empty")} hint={t("emptyHint")} />
        </div>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("tag")}</TableHead>
              <TableHead className="text-right">{t("total")}</TableHead>
              <TableHead className="text-right">{t("open")}</TableHead>
              <TableHead className="text-right">{t("won")}</TableHead>
              <TableHead className="text-right">{t("lost")}</TableHead>
              <TableHead className="text-right">{t("wonValue")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.tagId ?? "__none"}>
                <TableCell className="font-medium text-foreground">
                  {row.tagId === null ? (
                    <span className="text-muted-foreground">{t("none")}</span>
                  ) : (
                    row.name
                  )}
                </TableCell>
                <TableCell className="text-right">{row.total}</TableCell>
                <TableCell className="text-right">{row.open}</TableCell>
                <TableCell className="text-right">{row.won}</TableCell>
                <TableCell className="text-right">{row.lost}</TableCell>
                <TableCell className="text-right">
                  {formatCurrencyShort(row.wonValue, currency)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  )
}
