BEGIN;
ALTER TABLE public.s1_task ADD COLUMN "contractJson" JSONB, ADD COLUMN "controlJson" JSONB;
ALTER TABLE public.s1_task_row ADD COLUMN "planJson" JSONB;
COMMIT;
