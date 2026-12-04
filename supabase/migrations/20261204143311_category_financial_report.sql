alter table public.income_entries
  add constraint income_entries_category_required
  check (category_id is not null) not valid;

create or replace function public.get_project_category_report(
  target_project_id uuid,
  target_start_date date,
  target_end_date date
)
returns table (
  category_id uuid,
  category_name text,
  category_type public.category_type,
  category_status public.active_status,
  income_count bigint,
  income_total numeric,
  expense_count bigint,
  expense_total numeric
)
language sql
stable
security invoker
set search_path = public, private, pg_temp
as $$
  with bounds as (
    select
      case
        when extract(day from target_start_date) = 1
          then to_char(target_start_date, 'YYYY-MM')
        else to_char(target_start_date + interval '1 month', 'YYYY-MM')
      end as competence_start,
      to_char(target_end_date, 'YYYY-MM') as competence_end
  ),
  income_by_category as (
    select
      income.category_id,
      count(*) as income_count,
      coalesce(sum(income.amount), 0) as income_total
    from public.income_entries income
    where income.project_id = target_project_id
      and income.status = 'recebida'::public.income_status
      and income.received_date between target_start_date and target_end_date
    group by income.category_id
  ),
  expense_by_category as (
    select
      expense.category_id,
      count(*) as expense_count,
      coalesce(sum(expense.approved_value), 0) as expense_total
    from public.expenses expense
    cross join bounds
    where expense.project_id = target_project_id
      and expense.status <> 'cancelada'::public.expense_status
      and (
        expense.expected_date between target_start_date and target_end_date
        or (
          expense.expected_date is null
          and bounds.competence_start <= bounds.competence_end
          and expense.competence between bounds.competence_start and bounds.competence_end
        )
      )
    group by expense.category_id
  ),
  category_rows as (
    select
      category.id as category_id,
      category.name as category_name,
      category.type as category_type,
      category.status as category_status,
      coalesce(income.income_count, 0)::bigint as income_count,
      coalesce(income.income_total, 0)::numeric as income_total,
      coalesce(expense.expense_count, 0)::bigint as expense_count,
      coalesce(expense.expense_total, 0)::numeric as expense_total
    from public.categories category
    left join income_by_category income on income.category_id = category.id
    left join expense_by_category expense on expense.category_id = category.id
    where category.project_id = target_project_id
  ),
  unclassified_income as (
    select
      null::uuid as category_id,
      'Sem categoria'::text as category_name,
      'entrada'::public.category_type as category_type,
      null::public.active_status as category_status,
      coalesce(income.income_count, 0)::bigint as income_count,
      coalesce(income.income_total, 0)::numeric as income_total,
      0::bigint as expense_count,
      0::numeric as expense_total
    from income_by_category income
    where income.category_id is null
      and income.income_count > 0
  )
  select *
  from (
    select * from category_rows
    union all
    select * from unclassified_income
  ) report
  where private.has_project_access(target_project_id)
    and target_start_date is not null
    and target_end_date is not null
    and target_start_date <= target_end_date
  order by report.category_type, report.category_name, report.category_id
$$;

revoke all on function public.get_project_category_report(uuid, date, date)
from public, anon;

grant execute on function public.get_project_category_report(uuid, date, date)
to authenticated;
