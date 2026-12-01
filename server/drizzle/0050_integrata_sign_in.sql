ALTER TABLE "tenants" ADD COLUMN "integrata_org_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "integrata_sub" text;--> statement-breakpoint
CREATE UNIQUE INDEX "users_tenant_integrata_uq" ON "users" USING btree ("tenant_id","integrata_sub");--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_integrata_org_id_unique" UNIQUE("integrata_org_id");