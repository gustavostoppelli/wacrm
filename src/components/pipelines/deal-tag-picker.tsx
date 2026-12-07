"use client";

import type { Tag } from "@/types";

interface DealTagPickerProps {
  tags: Tag[];
  selectedIds: string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
  emptyText: string;
}

export function DealTagPicker({ tags, selectedIds, onChange, disabled, emptyText }: DealTagPickerProps) {
  if (tags.length === 0) {
    return <p className="text-xs text-muted-foreground">{emptyText}</p>;
  }
  const selected = new Set(selectedIds);
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange([...next]);
  };
  return (
    <div className="flex flex-wrap gap-1.5">
      {tags.map((tag) => {
        const on = selected.has(tag.id);
        return (
          <button
            key={tag.id}
            type="button"
            disabled={disabled}
            onClick={() => toggle(tag.id)}
            aria-pressed={on}
            className={`rounded-full border px-2.5 py-1 text-xs transition ${
              on ? "text-white" : "bg-transparent text-muted-foreground hover:bg-muted"
            }`}
            style={on ? { backgroundColor: tag.color, borderColor: tag.color } : undefined}
          >
            {tag.name}
          </button>
        );
      })}
    </div>
  );
}
