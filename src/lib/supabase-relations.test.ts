import { describe, expect, it } from "vitest";

import { relatedName, relatedRecord } from "./supabase-relations";

describe("relatedRecord", () => {
  it("normaliza relações muitos-para-um retornadas como objeto", () => {
    expect(relatedRecord<{ name: string }>({ name: "Obra" })).toEqual({
      name: "Obra",
    });
  });

  it("mantém compatibilidade com relações retornadas como lista", () => {
    expect(relatedName([{ name: "Doações" }])).toBe("Doações");
  });

  it("retorna nulo para relações ausentes ou inválidas", () => {
    expect(relatedRecord(null)).toBeNull();
    expect(relatedRecord([])).toBeNull();
    expect(relatedName("categoria")).toBeNull();
  });
});
