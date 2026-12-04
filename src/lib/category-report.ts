export type CategoryType = "entrada" | "saida" | "ambos";

export type CategoryReportRow = {
  category_id: string | null;
  category_name: string;
  category_type: CategoryType;
  category_status: "ativo" | "inativo" | null;
  income_count: number;
  income_total: number | string;
  expense_count: number;
  expense_total: number | string;
};

export function groupCategoryReport(rows: CategoryReportRow[]) {
  return {
    entrada: rows.filter((row) => row.category_type === "entrada"),
    saida: rows.filter((row) => row.category_type === "saida"),
    ambos: rows.filter((row) => row.category_type === "ambos"),
  };
}
