import { describe, expect, it } from "vitest";

import {
  type CategoryReportRow,
  groupCategoryReport,
} from "./category-report";

const row = (
  category_name: string,
  category_type: CategoryReportRow["category_type"],
): CategoryReportRow => ({
  category_id: crypto.randomUUID(),
  category_name,
  category_type,
  category_status: "ativo",
  income_count: 0,
  income_total: 0,
  expense_count: 0,
  expense_total: 0,
});

describe("groupCategoryReport", () => {
  it("separa entrada, saída e entrada/saída sem duplicar categorias", () => {
    const groups = groupCategoryReport([
      row("Doações", "entrada"),
      row("Materiais", "saida"),
      row("Geral", "ambos"),
    ]);

    expect(groups.entrada.map((item) => item.category_name)).toEqual([
      "Doações",
    ]);
    expect(groups.saida.map((item) => item.category_name)).toEqual([
      "Materiais",
    ]);
    expect(groups.ambos.map((item) => item.category_name)).toEqual(["Geral"]);
  });
});
