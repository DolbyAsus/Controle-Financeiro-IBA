"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import type { UserRole } from "@/lib/navigation";
import { isPaymentDateAllowed, paymentDateWindow } from "@/lib/payment-date";
import { createAdminClient } from "@/lib/supabase/admin";
import { getAuthCallbackUrl } from "@/lib/supabase/config";
import { createClient } from "@/lib/supabase/server";
import {
  getInvitationErrorMessage,
  normalizeInvitationInput,
} from "@/lib/user-invitations";

type ProfileContext = { id: string; churchId: string; role: UserRole };

const fieldLimits: Record<string, number> = {
  nome: 160, tipo: 80, descricao: 2000, responsavel: 120, observacoes: 2000,
  codigo: 30, titulo: 160, proponente: 160, telefone: 30, email: 160,
  prazo_execucao: 160, forma_pagamento: 160, forma_recebimento: 160,
  condicoes_pagamento: 500, escopo_incluso: 2000, escopo_excluso: 2000,
  garantia: 500, link_drive: 1000, link_comprovante: 1000, documento: 40,
  contato: 120, endereco: 500, origem: 160, destinatario_livre: 160,
  justificativa: 2000, funcao: 20, status: 40, tipo_pessoa: 30, funcao_projeto: 20,
  projeto_id: 36, etapa_id: 36, categoria_id: 36, fornecedor_id: 36, fornecedor_existente_id: 36,
  orcamento_id: 36, cotacao_id: 36, despesa_id: 36, pagamento_id: 36, entrada_id: 36, usuario_id: 36,
  categoria_principal_id: 36, ordem: 6, valor: 16, valor_total: 16,
  orcamento_planejado: 16, data_inicio: 10, data_pagamento: 10,
  data_recebimento: 10, data_prevista: 10, data_cotacao: 10, validade_proposta: 10,
  previsao_inicio: 10, previsao_termino: 10,
  retorno: 200,
};

function readText(formData: FormData, field: string, required = false) {
  const value = formData.get(field);
  const text = typeof value === "string" ? value.trim() : "";
  if (required && !text) throw new Error(`Preencha o campo ${field}.`);
  const maxLength = fieldLimits[field] ?? 2000;
  if (text.length > maxLength) throw new Error(`O campo ${field} aceita no máximo ${maxLength} caracteres.`);
  return text || null;
}

function readGoogleDriveUrl(formData: FormData, field: string) {
  const value = readText(formData, field);
  if (!value) return null;

  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !["drive.google.com", "docs.google.com"].includes(url.hostname)) {
      throw new Error();
    }
    return url.toString();
  } catch {
    throw new Error("Use apenas links HTTPS do Google Drive.");
  }
}

function readDate(formData: FormData, field: string) {
  const value = readText(formData, field);
  const parsedDate = value ? new Date(`${value}T12:00:00Z`) : null;
  if (value && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(parsedDate!.getTime()) || parsedDate!.toISOString().slice(0, 10) !== value)) throw new Error("Informe uma data válida.");
  return value;
}

function readNonNegativeNumber(formData: FormData, field: string) {
  const value = readText(formData, field);
  if (!value) return null;
  const number = Number(value.replace(",", "."));
  if (!Number.isFinite(number) || number < 0 || number > 999_999_999_999.99) throw new Error("Informe um valor numérico entre zero e 999.999.999.999,99.");
  return number;
}

function fail(path: string, error: unknown): never {
  const message = error instanceof Error ? error.message : "Não foi possível salvar o registro.";
  redirect(`${path}?erro=${encodeURIComponent(message)}`);
}

function returnPath(formData: FormData, fallback: string) {
  const value = formData.get("retorno");
  if (typeof value !== "string" || value.length > fieldLimits.retorno) return fallback;

  if (value === "/selecionar-projeto") return value;

  return /^\/projetos\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/(?:etapas|categorias|fornecedores|usuarios|cotacoes|comparar-cotacoes|orcamentos|despesas|pagamentos|entradas|relatorio-mensal)$/i.test(value)
    ? value
    : fallback;
}

function revalidateProjectContext(path: string) {
  revalidatePath(path);
  const match = path.match(/^\/projetos\/([0-9a-f-]{36})\//i);
  if (match) revalidatePath(`/projetos/${match[1]}/dashboard`);
}

async function currentProfile(roles: UserRole[]): Promise<ProfileContext> {
  const supabase = await createClient();
  const { data: claims, error: claimsError } = await supabase.auth.getClaims();
  const userId = claims?.claims?.sub;
  if (claimsError || !userId) throw new Error("Sua sessão expirou. Entre novamente.");

  const { data: profile, error } = await supabase
    .from("users_profile")
    .select("id, church_id, role, status")
    .eq("id", userId)
    .maybeSingle();
  if (error || !profile || profile.status !== "ativo") throw new Error("Seu perfil não está ativo.");
  if (!roles.includes(profile.role as UserRole)) throw new Error("Você não tem permissão para esta ação.");

  return { id: profile.id, churchId: profile.church_id, role: profile.role as UserRole };
}

async function currentProjectProfile(roles: UserRole[], projectId: string): Promise<ProfileContext> {
  const supabase = await createClient();
  const { data: claims, error: claimsError } = await supabase.auth.getClaims();
  const userId = claims?.claims?.sub;
  if (claimsError || !userId) throw new Error("Sua sessão expirou. Entre novamente.");
  const { data: profile, error } = await supabase
    .from("users_profile")
    .select("id, church_id, role, status")
    .eq("id", userId)
    .maybeSingle();
  if (error || !profile || profile.status !== "ativo") throw new Error("Seu perfil não está ativo.");
  const { data: project } = await supabase
    .from("projects")
    .select("id")
    .eq("id", projectId)
    .eq("church_id", profile.church_id)
    .maybeSingle();
  if (!project) throw new Error("Projeto não encontrado na sua igreja.");
  if (profile.role === "admin") return { id: profile.id, churchId: profile.church_id, role: "admin" };
  const { data: membership } = await supabase
    .from("project_memberships")
    .select("role")
    .eq("project_id", projectId)
    .eq("user_id", profile.id)
    .eq("status", "ativo")
    .maybeSingle();
  if (!membership || !roles.includes(membership.role as UserRole)) {
    throw new Error("Você não tem permissão para esta ação neste projeto.");
  }
  return { id: profile.id, churchId: profile.church_id, role: membership.role as UserRole };
}

async function currentProjectProfileFromForm(formData: FormData, roles: UserRole[]) {
  const projectId = readText(formData, "projeto_id");
  if (projectId) return currentProjectProfile(roles, projectId);
  return currentProfile(roles);
}

function databaseMessage(error: { message?: string } | null) {
  if (!error) return null;
  if (error.message?.includes("duplicate key")) return "Já existe um registro com estes dados.";
  if (error.message?.includes("Use apenas links HTTPS do Google Drive")) return "Use apenas links HTTPS do Google Drive.";
  const safeDatabaseMessages = [
    "Informe um fornecedor ou destinatário livre",
    "Escolha somente um fornecedor ou destinatário livre",
    "Fornecedor inválido",
    "Orçamento não encontrado",
    "O orçamento não possui fornecedor pendente",
    "Despesa não encontrada",
    "Não é possível registrar pagamento para esta despesa",
    "O pagamento não pode ser maior que o saldo da despesa",
    "A data do pagamento deve estar entre",
    "Pagamento não encontrado",
    "Somente Administrador do projeto ou Administrador global pode excluir pagamento",
    "Não é possível editar pagamento de despesa cancelada",
    "Projeto não encontrado",
    "A descrição da despesa é obrigatória",
    "Informe um valor de despesa maior que zero",
    "Cotação não encontrada",
    "A justificativa da reprovação é obrigatória",
    "Apenas cotações em análise podem ser reprovadas",
    "Sem permissão para reprovar cotação neste projeto",
    "A etapa precisa estar ativa e pertencer ao projeto informado",
    "A categoria precisa estar ativa, pertencer ao projeto e aceitar saídas",
    "Fornecedor inválido ou inativo",
    "Sem permissão para editar despesa neste projeto",
    "Não é possível editar despesa cancelada",
    "O valor da despesa não pode ser menor que o total já pago",
    "A descrição da despesa é obrigatória e aceita no máximo 2000 caracteres",
    "Sem permissão para editar entrada neste projeto",
    "Entrada não encontrada",
    "Data e valor de entrada são obrigatórios",
    "A origem é obrigatória e aceita no máximo 160 caracteres",
    "A categoria precisa estar ativa, pertencer ao projeto e aceitar entradas",
    "Sem permissão para editar orçamento neste projeto",
    "Somente orçamentos pendentes podem ser editados",
    "O título é obrigatório e aceita no máximo 160 caracteres",
    "Informe um valor de orçamento maior que zero",
    "Sem permissão para gerenciar usuários deste projeto",
    "Somente o Administrador geral pode incluir novos usuários no projeto",
    "Usuário ou projeto inválido para esta igreja",
  ];
  if (safeDatabaseMessages.some((message) => error.message?.includes(message))) return error.message;
  return "Não foi possível salvar o registro. Verifique os dados e tente novamente.";
}

export async function createProject(formData: FormData) {
  const returnTo = returnPath(formData, "/projetos");
  try {
    const profile = await currentProfile(["admin"]);
    const supabase = await createClient();
    const name = readText(formData, "nome", true);
    const startDate = readDate(formData, "data_inicio");
    const endDate = readDate(formData, "previsao_termino");
    if (startDate && endDate && endDate < startDate) throw new Error("A previsão de término deve ser posterior ao início.");
    const { error } = await supabase.from("projects").insert({
      church_id: profile.churchId,
      name,
      description: readText(formData, "descricao"),
      project_type: readText(formData, "tipo"),
      start_date: startDate,
      expected_end_date: endDate,
      status: readText(formData, "status", true),
      main_responsible: readText(formData, "responsavel"),
      notes: readText(formData, "observacoes"),
      created_by: profile.id,
      updated_by: profile.id,
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/projetos");
    revalidatePath("/selecionar-projeto");
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Projeto+cadastrado+com+sucesso.`);
}

export async function createStage(formData: FormData) {
  const returnTo = returnPath(formData, "/etapas");
  try {
    const projectId = readText(formData, "projeto_id", true);
    const profile = await currentProjectProfile(["admin", "financeiro"], projectId!);
    const supabase = await createClient();
    const plannedBudget = readNonNegativeNumber(formData, "orcamento_planejado") ?? 0;
    const startDate = readDate(formData, "previsao_inicio");
    const endDate = readDate(formData, "previsao_termino");
    if (startDate && endDate && endDate < startDate) throw new Error("A previsão de término deve ser posterior ao início.");
    const sortValue = readText(formData, "ordem");
    const sortOrder = sortValue ? Number(sortValue) : null;
    if (sortOrder !== null && (!Number.isInteger(sortOrder) || sortOrder < 0)) throw new Error("A ordem deve ser um número inteiro positivo.");
    const { data: lastStage } = await supabase.from("project_stages").select("sort_order").eq("project_id", projectId).order("sort_order", { ascending: false }).limit(1).maybeSingle();
    const { error } = await supabase.from("project_stages").insert({
      project_id: projectId,
      code: readText(formData, "codigo"),
      name: readText(formData, "nome", true),
      description: readText(formData, "descricao"),
      sort_order: sortOrder ?? (lastStage?.sort_order ?? -1) + 1,
      planned_budget: plannedBudget,
      expected_start_date: startDate,
      expected_end_date: endDate,
      status: readText(formData, "status", true),
      notes: readText(formData, "observacoes"),
      created_by: profile.id,
      updated_by: profile.id,
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/etapas");
    revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Etapa+cadastrada+com+sucesso.`);
}

export async function createCategory(formData: FormData) {
  const returnTo = returnPath(formData, "/categorias");
  try {
    const projectId = readText(formData, "projeto_id", true);
    const profile = await currentProjectProfile(["admin", "financeiro"], projectId!);
    const supabase = await createClient();
    const { error } = await supabase.from("categories").insert({
      project_id: projectId,
      name: readText(formData, "nome", true),
      type: readText(formData, "tipo", true),
      description: readText(formData, "descricao"),
      status: readText(formData, "status", true),
      created_by: profile.id,
      updated_by: profile.id,
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/categorias");
    revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Categoria+cadastrada+com+sucesso.`);
}

export async function createSupplier(formData: FormData) {
  const returnTo = returnPath(formData, "/fornecedores");
  let projectId: string | null = null;
  try {
    projectId = readText(formData, "projeto_id");
    if (projectId) {
      await currentProjectProfile(["admin", "financeiro"], projectId);
    } else {
      await currentProfile(["admin"]);
    }
    const supabase = await createClient();
    const { error } = await supabase.rpc("create_supplier_with_project", {
      target_project_id: projectId,
      supplier_name: readText(formData, "nome", true),
      supplier_person_type: readText(formData, "tipo_pessoa"),
      supplier_document: readText(formData, "documento"),
      supplier_main_contact: readText(formData, "contato"),
      supplier_phone: readText(formData, "telefone"),
      supplier_email: readText(formData, "email"),
      supplier_address: readText(formData, "endereco"),
      supplier_main_category_id: readText(formData, "categoria_principal_id"),
      supplier_status: readText(formData, "status", true),
      supplier_notes: readText(formData, "observacoes"),
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/fornecedores");
    revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=${projectId ? "Fornecedor+cadastrado+e+vinculado+ao+projeto." : "Fornecedor+cadastrado+com+sucesso."}`);
}

export async function linkSupplierToProject(formData: FormData) {
  const returnTo = returnPath(formData, "/fornecedores");
  try {
    const projectId = readText(formData, "projeto_id", true)!;
    await currentProjectProfile(["admin", "financeiro"], projectId);
    const supabase = await createClient();
    const { error } = await supabase.rpc("link_supplier_to_project", {
      target_project_id: projectId,
      target_supplier_id: readText(formData, "fornecedor_existente_id", true),
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/fornecedores");
    revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Fornecedor+vinculado+ao+projeto.`);
}

export async function createQuotation(formData: FormData) {
  const returnTo = returnPath(formData, "/cotacoes");
  try {
    const projectId = readText(formData, "projeto_id", true);
    await currentProjectProfile(["admin", "financeiro", "aprovador"], projectId!);
    const supabase = await createClient();
    const totalValue = readNonNegativeNumber(formData, "valor_total");
    if (!totalValue) throw new Error("Informe um valor total maior que zero.");
    const quotationDate = readDate(formData, "data_cotacao");
    const validUntil = readDate(formData, "validade_proposta");
    if (quotationDate && validUntil && validUntil < quotationDate) throw new Error("A validade da proposta deve ser posterior à data da cotação.");
    const supplierId = readText(formData, "fornecedor_id");
    if (supplierId) {
      const { data: supplierLink } = await supabase
        .from("project_suppliers")
        .select("supplier_id, suppliers!inner(status)")
        .eq("project_id", projectId!)
        .eq("supplier_id", supplierId)
        .eq("status", "ativo")
        .eq("suppliers.status", "ativo")
        .maybeSingle();
      if (!supplierLink) throw new Error("Fornecedor inválido ou inativo para este projeto.");
    }
    const { error } = await supabase.from("quotations").insert({
      project_id: projectId,
      stage_id: readText(formData, "etapa_id", true),
      category_id: readText(formData, "categoria_id", true),
      title: readText(formData, "titulo", true),
      description: readText(formData, "descricao"),
      proponent_name: readText(formData, "proponente", true),
      supplier_id: supplierId,
      proponent_phone: readText(formData, "telefone"),
      proponent_email: readText(formData, "email"),
      total_value: totalValue,
      execution_deadline: readText(formData, "prazo_execucao"),
      quotation_date: quotationDate,
      proposal_valid_until: validUntil,
      payment_method: readText(formData, "forma_pagamento"),
      payment_terms: readText(formData, "condicoes_pagamento"),
      included_scope: readText(formData, "escopo_incluso"),
      excluded_scope: readText(formData, "escopo_excluso"),
      warranty: readText(formData, "garantia"),
      notes: readText(formData, "observacoes"),
      drive_document_url: readGoogleDriveUrl(formData, "link_drive"),
      status: "em_analise",
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/cotacoes");
    revalidatePath("/comparar-cotacoes");
    revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Cotação+cadastrada+com+sucesso.`);
}

export async function updateQuotation(formData: FormData) {
  const returnTo = returnPath(formData, "/cotacoes");
  try {
    const quotationId = readText(formData, "cotacao_id", true);
    const targetProjectId = readText(formData, "projeto_id", true);
    const supabase = await createClient();
    const { data: quotation, error: quotationError } = await supabase
      .from("quotations")
      .select("project_id, status")
      .eq("id", quotationId!)
      .maybeSingle();
    if (quotationError || !quotation) throw new Error("Cotação não encontrada.");
    if (quotation.status !== "em_analise") {
      throw new Error("Apenas cotações em análise podem ser editadas.");
    }
    await currentProjectProfile(
      ["admin", "financeiro", "aprovador"],
      quotation.project_id,
    );
    if (targetProjectId !== quotation.project_id) {
      await currentProjectProfile(["admin", "financeiro", "aprovador"], targetProjectId!);
    }
    const totalValue = readNonNegativeNumber(formData, "valor_total");
    if (!totalValue) throw new Error("Informe um valor total maior que zero.");
    const quotationDate = readDate(formData, "data_cotacao");
    const validUntil = readDate(formData, "validade_proposta");
    if (quotationDate && validUntil && validUntil < quotationDate) {
      throw new Error("A validade da proposta deve ser posterior à data da cotação.");
    }
    const supplierId = readText(formData, "fornecedor_id");
    if (supplierId) {
      const { data: supplierLink } = await supabase
        .from("project_suppliers")
        .select("supplier_id")
        .eq("project_id", targetProjectId!)
        .eq("supplier_id", supplierId)
        .eq("status", "ativo")
        .maybeSingle();
      if (!supplierLink) throw new Error("Fornecedor inválido ou inativo para este projeto.");
    }
    const { error } = await supabase.rpc("update_quotation", {
      target_quotation_id: quotationId,
      target_project_id: targetProjectId,
      target_stage_id: readText(formData, "etapa_id", true),
      target_category_id: readText(formData, "categoria_id", true),
      target_title: readText(formData, "titulo", true),
      target_description: readText(formData, "descricao"),
      target_proponent_name: readText(formData, "proponente", true),
      target_supplier_id: supplierId,
      target_proponent_phone: readText(formData, "telefone"),
      target_proponent_email: readText(formData, "email"),
      target_total_value: totalValue,
      target_execution_deadline: readText(formData, "prazo_execucao"),
      target_quotation_date: quotationDate,
      target_proposal_valid_until: validUntil,
      target_payment_method: readText(formData, "forma_pagamento"),
      target_payment_terms: readText(formData, "condicoes_pagamento"),
      target_included_scope: readText(formData, "escopo_incluso"),
      target_excluded_scope: readText(formData, "escopo_excluso"),
      target_warranty: readText(formData, "garantia"),
      target_notes: readText(formData, "observacoes"),
      target_drive_document_url: readGoogleDriveUrl(formData, "link_drive"),
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/cotacoes");
    revalidatePath("/comparar-cotacoes");
    revalidatePath("/historico");
    revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Cotação+atualizada+com+sucesso.`);
}

export async function approveQuotation(formData: FormData) {
  const returnTo = returnPath(formData, "/comparar-cotacoes");
  try {
    const quotationId = readText(formData, "cotacao_id", true);
    const justification = readText(formData, "justificativa", true);
    const supabase = await createClient();
    const { data: quotation, error: quotationError } = await supabase
      .from("quotations")
      .select("project_id")
      .eq("id", quotationId!)
      .maybeSingle();
    if (quotationError || !quotation) throw new Error("Cotação não encontrada.");
    await currentProjectProfile(["admin", "financeiro", "aprovador"], quotation.project_id);
    const { error } = await supabase.rpc("approve_quotation", {
      target_quotation_id: quotationId,
      justification,
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/cotacoes");
    revalidatePath("/comparar-cotacoes");
    revalidatePath("/orcamentos");
    revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Cotação+aprovada+e+orçamento+gerado+com+sucesso.`);
}

export async function rejectQuotation(formData: FormData) {
  const returnTo = returnPath(formData, "/comparar-cotacoes");
  try {
    const quotationId = readText(formData, "cotacao_id", true);
    const justification = readText(formData, "justificativa", true);
    const supabase = await createClient();
    const { data: quotation, error: quotationError } = await supabase
      .from("quotations")
      .select("project_id")
      .eq("id", quotationId!)
      .maybeSingle();
    if (quotationError || !quotation) throw new Error("Cotação não encontrada.");
    await currentProjectProfile(["admin", "financeiro", "aprovador"], quotation.project_id);
    const { error } = await supabase.rpc("reject_quotation", {
      target_quotation_id: quotationId,
      justification,
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/cotacoes");
    revalidatePath("/comparar-cotacoes");
    revalidatePath("/dashboard");
    revalidatePath("/historico");
    revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Cotação+reprovada+e+encerrada+com+sucesso.`);
}

export async function resolveBudgetRecipient(formData: FormData) {
  const returnTo = returnPath(formData, "/orcamentos");
  try {
    await currentProjectProfileFromForm(formData, ["admin", "financeiro"]);
    const budgetId = readText(formData, "orcamento_id", true);
    const supplierId = readText(formData, "fornecedor_id");
    const recipient = readText(formData, "destinatario_livre");
    if (!supplierId && !recipient) throw new Error("Informe um fornecedor ou destinatário livre.");
    const supabase = await createClient();
    const { error } = await supabase.rpc("resolve_budget_recipient", { target_budget_id: budgetId, target_supplier_id: supplierId, recipient });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/orcamentos");
    revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Destinatário+definido.+O+orçamento+está+pronto+para+aprovação.`);
}

export async function approveBudgetAsExpense(formData: FormData) {
  const returnTo = returnPath(formData, "/orcamentos");
  try {
    await currentProjectProfileFromForm(formData, ["admin", "financeiro"]);
    const supabase = await createClient();
    const { error } = await supabase.rpc("approve_budget_as_expense", { target_budget_id: readText(formData, "orcamento_id", true) });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/orcamentos");
    revalidatePath("/despesas");
    revalidatePath("/pagamentos");
    revalidatePath("/dashboard");
    revalidatePath("/relatorio-mensal");
    revalidatePath("/historico");
    revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Orçamento+aprovado+e+despesa+criada+com+sucesso.`);
}

export async function createManualExpense(formData: FormData) {
  const returnTo = returnPath(formData, "/despesas");
  try {
    await currentProjectProfileFromForm(formData, ["admin", "financeiro"]);
    const supplierId = readText(formData, "fornecedor_id");
    const recipient = readText(formData, "destinatario_livre");
    if (!supplierId && !recipient) throw new Error("Informe um fornecedor ou destinatário livre.");
    if (supplierId && recipient) throw new Error("Escolha somente um fornecedor ou destinatário livre.");

    const value = readNonNegativeNumber(formData, "valor");
    if (!value) throw new Error("Informe um valor de despesa maior que zero.");

    const supabase = await createClient();
    const { error } = await supabase.rpc("create_manual_expense", {
      target_project_id: readText(formData, "projeto_id", true),
      target_stage_id: readText(formData, "etapa_id", true),
      target_category_id: readText(formData, "categoria_id", true),
      target_supplier_id: supplierId,
      recipient,
      target_description: readText(formData, "descricao", true),
      target_value: value,
      target_expected_date: readDate(formData, "data_prevista"),
      document_url: readGoogleDriveUrl(formData, "link_drive"),
      expense_notes: readText(formData, "observacoes"),
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/despesas");
    revalidatePath("/pagamentos");
    revalidatePath("/dashboard");
    revalidatePath("/relatorio-mensal");
    revalidatePath("/historico");
    revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Despesa+manual+cadastrada+com+sucesso.`);
}

export async function updateExpense(formData: FormData) {
  const returnTo = returnPath(formData, "/despesas");
  try {
    const expenseId = readText(formData, "despesa_id", true);
    const value = readNonNegativeNumber(formData, "valor");
    if (!value) throw new Error("Informe um valor de despesa maior que zero.");
    const supplierId = readText(formData, "fornecedor_id");
    const recipient = readText(formData, "destinatario_livre");
    if (!supplierId && !recipient) throw new Error("Informe um fornecedor ou destinatário livre.");
    if (supplierId && recipient) throw new Error("Escolha somente um fornecedor ou destinatário livre.");

    const supabase = await createClient();
    const { data: expense, error: expenseError } = await supabase
      .from("expenses")
      .select("project_id")
      .eq("id", expenseId!)
      .maybeSingle();
    if (expenseError || !expense) throw new Error("Despesa não encontrada.");
    await currentProjectProfile(["admin", "financeiro"], expense.project_id);
    const { error } = await supabase.rpc("update_expense", {
      target_expense_id: expenseId,
      target_stage_id: readText(formData, "etapa_id", true),
      target_category_id: readText(formData, "categoria_id", true),
      target_supplier_id: supplierId,
      recipient,
      target_description: readText(formData, "descricao", true),
      target_value: value,
      target_expected_date: readDate(formData, "data_prevista"),
      document_url: readGoogleDriveUrl(formData, "link_drive"),
      expense_notes: readText(formData, "observacoes"),
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/despesas"); revalidatePath("/pagamentos"); revalidatePath("/dashboard"); revalidatePath("/relatorio-mensal"); revalidatePath("/historico"); revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Despesa+atualizada+com+sucesso.`);
}

export async function registerPayment(formData: FormData) {
  const returnTo = returnPath(formData, "/pagamentos");
  try {
    await currentProjectProfileFromForm(formData, ["admin", "financeiro"]);
    const amount = readNonNegativeNumber(formData, "valor");
    if (!amount) throw new Error("Informe um valor de pagamento maior que zero.");
    const paymentDate = readDate(formData, "data_pagamento");
    if (!paymentDate) throw new Error("Informe a data do pagamento.");
    if (!isPaymentDateAllowed(paymentDate)) {
      const { minimum, maximum } = paymentDateWindow();
      throw new Error(`A data do pagamento deve estar entre ${minimum.split("-").reverse().join("/")} e ${maximum.split("-").reverse().join("/")}.`);
    }
    const supabase = await createClient();
    const { error } = await supabase.rpc("register_payment", {
      target_expense_id: readText(formData, "despesa_id", true), target_amount: amount, target_payment_date: paymentDate,
      target_payment_method: readText(formData, "forma_pagamento"), receipt_url: readGoogleDriveUrl(formData, "link_comprovante"), payment_notes: readText(formData, "observacoes"),
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/despesas");
    revalidatePath("/pagamentos");
    revalidatePath("/dashboard");
    revalidatePath("/relatorio-mensal");
    revalidatePath("/historico");
    revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Pagamento+registrado+com+sucesso.`);
}

export async function updatePayment(formData: FormData) {
  const returnTo = returnPath(formData, "/pagamentos");
  try {
    const paymentId = readText(formData, "pagamento_id", true);
    const amount = readNonNegativeNumber(formData, "valor");
    if (!amount) throw new Error("Informe um valor de pagamento maior que zero.");
    const paymentDate = readDate(formData, "data_pagamento");
    if (!paymentDate) throw new Error("Informe a data do pagamento.");
    if (!isPaymentDateAllowed(paymentDate)) {
      const { minimum, maximum } = paymentDateWindow();
      throw new Error(`A data do pagamento deve estar entre ${minimum.split("-").reverse().join("/")} e ${maximum.split("-").reverse().join("/")}.`);
    }
    const supabase = await createClient();
    const { data: payment, error: paymentError } = await supabase
      .from("payments")
      .select("project_id")
      .eq("id", paymentId!)
      .maybeSingle();
    if (paymentError || !payment) throw new Error("Pagamento não encontrado.");
    await currentProjectProfile(["admin", "financeiro"], payment.project_id);
    const { error } = await supabase.rpc("update_payment", {
      target_payment_id: paymentId,
      target_amount: amount,
      target_payment_date: paymentDate,
      target_payment_method: readText(formData, "forma_pagamento"),
      receipt_url: readGoogleDriveUrl(formData, "link_comprovante"),
      payment_notes: readText(formData, "observacoes"),
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/despesas");
    revalidatePath("/pagamentos");
    revalidatePath("/dashboard");
    revalidatePath("/relatorio-mensal");
    revalidatePath("/historico");
    revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Pagamento+atualizado+com+sucesso.`);
}

export async function deletePayment(formData: FormData) {
  const returnTo = returnPath(formData, "/pagamentos");
  try {
    const paymentId = readText(formData, "pagamento_id", true);
    const supabase = await createClient();
    const { data: payment, error: paymentError } = await supabase
      .from("payments")
      .select("project_id")
      .eq("id", paymentId!)
      .maybeSingle();
    if (paymentError || !payment) throw new Error("Pagamento não encontrado.");
    await currentProjectProfile(["admin"], payment.project_id);
    const { error } = await supabase.rpc("delete_payment", { target_payment_id: paymentId });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/despesas");
    revalidatePath("/pagamentos");
    revalidatePath("/dashboard");
    revalidatePath("/relatorio-mensal");
    revalidatePath("/historico");
    revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Pagamento+excluído+e+despesa+recalculada+com+sucesso.`);
}

export async function createIncomeEntry(formData: FormData) {
  const returnTo = returnPath(formData, "/entradas");
  try {
    const projectId = readText(formData, "projeto_id", true);
    const profile = await currentProjectProfile(["admin", "financeiro"], projectId!);
    const amount = readNonNegativeNumber(formData, "valor");
    if (!amount) throw new Error("Informe um valor recebido maior que zero.");
    const receivedDate = readDate(formData, "data_recebimento");
    if (!receivedDate) throw new Error("Informe a data do recebimento.");
    const categoryId = readText(formData, "categoria_id", true);
    const supabase = await createClient();
    const { error } = await supabase.from("income_entries").insert({
      project_id: projectId,
      category_id: categoryId,
      received_date: receivedDate,
      amount,
      origin: readText(formData, "origem", true),
      description: readText(formData, "descricao"),
      payment_method: readText(formData, "forma_recebimento"),
      drive_receipt_url: readGoogleDriveUrl(formData, "link_comprovante"),
      status: "recebida",
      registered_by: profile.id,
      notes: readText(formData, "observacoes"),
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/entradas");
    revalidatePath("/dashboard");
    revalidatePath("/relatorio-mensal");
    revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Entrada+registrada+com+sucesso.`);
}

export async function updateIncomeEntry(formData: FormData) {
  const returnTo = returnPath(formData, "/entradas");
  try {
    const incomeId = readText(formData, "entrada_id", true);
    const amount = readNonNegativeNumber(formData, "valor");
    if (!amount) throw new Error("Informe um valor recebido maior que zero.");
    const receivedDate = readDate(formData, "data_recebimento");
    if (!receivedDate) throw new Error("Informe a data do recebimento.");
    const categoryId = readText(formData, "categoria_id", true);
    const supabase = await createClient();
    const { data: income, error: incomeError } = await supabase
      .from("income_entries")
      .select("project_id")
      .eq("id", incomeId!)
      .maybeSingle();
    if (incomeError || !income) throw new Error("Entrada não encontrada.");
    await currentProjectProfile(["admin", "financeiro"], income.project_id);
    const { error } = await supabase.rpc("update_income_entry", {
      target_income_id: incomeId,
      target_category_id: categoryId,
      target_received_date: receivedDate,
      target_amount: amount,
      target_origin: readText(formData, "origem", true),
      target_description: readText(formData, "descricao"),
      target_payment_method: readText(formData, "forma_recebimento"),
      receipt_url: readGoogleDriveUrl(formData, "link_comprovante"),
      income_notes: readText(formData, "observacoes"),
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/entradas"); revalidatePath("/dashboard"); revalidatePath("/relatorio-mensal"); revalidatePath("/historico"); revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Entrada+atualizada+com+sucesso.`);
}

export async function updatePendingBudget(formData: FormData) {
  const returnTo = returnPath(formData, "/orcamentos");
  try {
    const budgetId = readText(formData, "orcamento_id", true);
    const value = readNonNegativeNumber(formData, "valor");
    if (!value) throw new Error("Informe um valor de orçamento maior que zero.");
    const supplierId = readText(formData, "fornecedor_id");
    const recipient = readText(formData, "destinatario_livre");
    if (supplierId && recipient) throw new Error("Escolha somente um fornecedor ou destinatário livre.");
    const supabase = await createClient();
    const { data: budget, error: budgetError } = await supabase
      .from("budgets")
      .select("project_id")
      .eq("id", budgetId!)
      .maybeSingle();
    if (budgetError || !budget) throw new Error("Orçamento não encontrado.");
    await currentProjectProfile(["admin", "financeiro"], budget.project_id);
    const { error } = await supabase.rpc("update_pending_budget", {
      target_budget_id: budgetId,
      target_stage_id: readText(formData, "etapa_id", true),
      target_category_id: readText(formData, "categoria_id", true),
      target_supplier_id: supplierId,
      recipient,
      target_title: readText(formData, "titulo", true),
      target_description: readText(formData, "descricao"),
      target_value: value,
      target_payment_method: readText(formData, "forma_pagamento"),
      target_payment_terms: readText(formData, "condicoes_pagamento"),
      target_expected_date: readDate(formData, "data_prevista"),
      document_url: readGoogleDriveUrl(formData, "link_drive"),
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/orcamentos"); revalidatePath("/despesas"); revalidatePath("/dashboard"); revalidatePath("/relatorio-mensal"); revalidatePath("/historico"); revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Orçamento+atualizado+com+sucesso.`);
}

export async function manageUserProfile(formData: FormData) {
  try {
    await currentProfile(["admin"]);
    const supabase = await createClient();
    const { error } = await supabase.rpc("manage_user_profile", {
      target_user_id: readText(formData, "usuario_id", true),
      target_role: readText(formData, "funcao", true),
      target_status: readText(formData, "status", true),
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/usuarios");
    revalidatePath("/historico");
  } catch (error) { fail("/usuarios", error); }
  redirect("/usuarios?mensagem=Perfil+atualizado+com+sucesso.");
}

export async function inviteUser(formData: FormData) {
  const requestedProjectId = readText(formData, "projeto_id");
  const projectId =
    requestedProjectId &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(
      requestedProjectId,
    )
      ? requestedProjectId
      : null;
  const returnTo = returnPath(
    formData,
    projectId ? `/projetos/${projectId}/usuarios` : "/usuarios",
  );

  try {
    if (requestedProjectId && !projectId)
      throw new Error("Projeto inválido para este convite.");
    if (projectId) await currentProjectProfile(["admin"], projectId);
    else await currentProfile(["admin"]);

    const invitation = normalizeInvitationInput({
      name: readText(formData, "nome", true)!,
      email: readText(formData, "email", true)!,
      role: readText(
        formData,
        projectId ? "funcao_projeto" : "funcao",
        true,
      )!,
    });
    const admin = createAdminClient();
    const { data, error: inviteError } =
      await admin.auth.admin.inviteUserByEmail(invitation.email, {
        data: { name: invitation.name },
        redirectTo: getAuthCallbackUrl(),
      });

    if (inviteError) throw new Error(getInvitationErrorMessage(inviteError));
    if (!data.user?.id)
      throw new Error("O serviço de autenticação não confirmou o convite.");

    try {
      const supabase = await createClient();
      const { error } = projectId
        ? await supabase.rpc("manage_project_membership", {
            target_project_id: projectId,
            target_user_id: data.user.id,
            target_role: invitation.role,
            target_status: "ativo",
          })
        : invitation.role !== "visualizador"
          ? await supabase.rpc("manage_user_profile", {
              target_user_id: data.user.id,
              target_role: invitation.role,
              target_status: "ativo",
            })
          : { error: null };
      const message = databaseMessage(error);
      if (message) throw new Error(message);
    } catch (error) {
      const { error: cleanupError } = await admin.auth.admin.deleteUser(
        data.user.id,
      );
      if (cleanupError)
        throw new Error(
          "O convite foi enviado, mas o acesso não pôde ser concluído. Avise o administrador antes de tentar novamente.",
        );
      throw error;
    }

    revalidatePath("/usuarios");
    revalidatePath("/selecionar-projeto");
    revalidatePath("/historico");
    if (projectId) revalidateProjectContext(returnTo);
  } catch (error) {
    fail(returnTo, error);
  }

  redirect(`${returnTo}?mensagem=Convite+enviado+com+sucesso.`);
}

export async function manageProjectMembership(formData: FormData) {
  const returnTo = returnPath(formData, "/selecionar-projeto");
  try {
    const projectId = readText(formData, "projeto_id", true);
    const userId = readText(formData, "usuario_id", true);
    const role = readText(formData, "funcao_projeto", true);
    const status = readText(formData, "status", true);
    if (!role || !["admin", "financeiro", "aprovador", "visualizador"].includes(role)) {
      throw new Error("Selecione uma função de projeto válida.");
    }
    if (!status || !["ativo", "inativo"].includes(status)) {
      throw new Error("Selecione um status válido.");
    }
    await currentProjectProfile(["admin"], projectId!);
    const supabase = await createClient();
    const { error } = await supabase.rpc("manage_project_membership", {
      target_project_id: projectId,
      target_user_id: userId,
      target_role: role,
      target_status: status,
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidateProjectContext(returnTo);
    revalidatePath("/selecionar-projeto");
    revalidatePath("/usuarios");
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Vínculo+do+usuário+atualizado+com+sucesso.`);
}

async function ensureUpdated(
  request: PromiseLike<{ data: { id: string }[] | null; error: { message?: string } | null }>,
) {
  const { data, error } = await request;
  const message = databaseMessage(error);
  if (message) throw new Error(message);
  if (!data?.length) throw new Error("Registro não encontrado ou sem permissão para alterá-lo.");
}

export async function updateProject(formData: FormData) {
  try {
    const profile = await currentProfile(["admin"]);
    const startDate = readDate(formData, "data_inicio");
    const endDate = readDate(formData, "previsao_termino");
    if (startDate && endDate && endDate < startDate) throw new Error("A previsão de término deve ser posterior ao início.");
    const supabase = await createClient();
    await ensureUpdated(supabase.from("projects").update({
      name: readText(formData, "nome", true), project_type: readText(formData, "tipo"), description: readText(formData, "descricao"),
      start_date: startDate, expected_end_date: endDate, main_responsible: readText(formData, "responsavel"),
      status: readText(formData, "status", true), notes: readText(formData, "observacoes"), updated_by: profile.id,
    }).eq("id", readText(formData, "projeto_id", true)).select("id"));
    revalidatePath("/projetos"); revalidatePath("/dashboard"); revalidatePath("/relatorio-mensal"); revalidatePath("/historico");
  } catch (error) { fail("/projetos", error); }
  redirect("/projetos?mensagem=Projeto+atualizado+com+sucesso.");
}

export async function updateStage(formData: FormData) {
  const returnTo = returnPath(formData, "/etapas");
  try {
    const stageId = readText(formData, "etapa_id", true)!;
    const supabase = await createClient();
    const { data: stage, error: stageError } = await supabase
      .from("project_stages")
      .select("project_id")
      .eq("id", stageId)
      .maybeSingle();
    if (stageError || !stage) throw new Error("Etapa não encontrada.");
    const profile = await currentProjectProfile(["admin", "financeiro"], stage.project_id);
    const startDate = readDate(formData, "previsao_inicio"); const endDate = readDate(formData, "previsao_termino");
    if (startDate && endDate && endDate < startDate) throw new Error("A previsão de término deve ser posterior ao início.");
    const order = Number(readText(formData, "ordem", true));
    if (!Number.isInteger(order) || order < 0) throw new Error("A ordem deve ser um número inteiro positivo.");
    const plannedBudget = readNonNegativeNumber(formData, "orcamento_planejado");
    if (plannedBudget === null) throw new Error("Informe o orçamento planejado.");
    await ensureUpdated(supabase.from("project_stages").update({
      name: readText(formData, "nome", true), code: readText(formData, "codigo"), description: readText(formData, "descricao"),
      sort_order: order, planned_budget: plannedBudget, expected_start_date: startDate, expected_end_date: endDate,
      status: readText(formData, "status", true), notes: readText(formData, "observacoes"), updated_by: profile.id,
    }).eq("id", stageId).select("id"));
    revalidatePath("/etapas"); revalidatePath("/dashboard"); revalidatePath("/relatorio-mensal"); revalidatePath("/historico"); revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Etapa+atualizada+com+sucesso.`);
}

export async function updateCategory(formData: FormData) {
  const returnTo = returnPath(formData, "/categorias");
  try {
    const categoryId = readText(formData, "categoria_id", true)!;
    const supabase = await createClient();
    const { data: category, error: categoryError } = await supabase
      .from("categories")
      .select("project_id")
      .eq("id", categoryId)
      .maybeSingle();
    if (categoryError || !category) throw new Error("Categoria não encontrada.");
    const profile = await currentProjectProfile(["admin", "financeiro"], category.project_id);
    await ensureUpdated(supabase.from("categories").update({
      name: readText(formData, "nome", true), type: readText(formData, "tipo", true), description: readText(formData, "descricao"),
      status: readText(formData, "status", true), updated_by: profile.id,
    }).eq("id", categoryId).select("id"));
    revalidatePath("/categorias"); revalidatePath("/historico"); revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Categoria+atualizada+com+sucesso.`);
}

export async function updateSupplier(formData: FormData) {
  const returnTo = returnPath(formData, "/fornecedores");
  try {
    const projectId = readText(formData, "projeto_id");
    if (projectId) {
      await currentProjectProfile(["admin", "financeiro"], projectId);
    } else {
      await currentProfile(["admin"]);
    }
    const supabase = await createClient();
    const categoryId = readText(formData, "categoria_principal_id");
    const personType = readText(formData, "tipo_pessoa");
    const status = readText(formData, "status", true);
    if (personType && !["pessoa_juridica", "pessoa_fisica", "outro"].includes(personType)) {
      throw new Error("Selecione um tipo de pessoa válido.");
    }
    if (!status || !["ativo", "inativo", "bloqueado"].includes(status)) {
      throw new Error("Selecione um status de fornecedor válido.");
    }
    const { error } = await supabase.rpc("update_supplier", {
      target_supplier_id: readText(formData, "fornecedor_id", true),
      target_project_id: projectId,
      supplier_name: readText(formData, "nome", true),
      supplier_person_type: personType,
      supplier_document: readText(formData, "documento"),
      supplier_main_contact: readText(formData, "contato"),
      supplier_phone: readText(formData, "telefone"),
      supplier_email: readText(formData, "email"),
      supplier_address: readText(formData, "endereco"),
      supplier_main_category_id: categoryId,
      supplier_status: status,
      supplier_notes: readText(formData, "observacoes"),
    });
    const message = databaseMessage(error);
    if (message) throw new Error(message);
    revalidatePath("/fornecedores"); revalidatePath("/historico"); revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Fornecedor+atualizado+com+sucesso.`);
}

export async function cancelExpense(formData: FormData) {
  const returnTo = returnPath(formData, "/despesas");
  try {
    await currentProjectProfileFromForm(formData, ["admin", "financeiro"]); const supabase = await createClient();
    const { error } = await supabase.rpc("cancel_expense", {
      target_expense_id: readText(formData, "despesa_id", true), justification: readText(formData, "justificativa", true),
    });
    const message = databaseMessage(error); if (message) throw new Error(message);
    revalidatePath("/despesas"); revalidatePath("/dashboard"); revalidatePath("/relatorio-mensal"); revalidatePath("/historico"); revalidateProjectContext(returnTo);
  } catch (error) { fail(returnTo, error); }
  redirect(`${returnTo}?mensagem=Despesa+cancelada+e+histórico+registrado.`);
}
