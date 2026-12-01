CREATE TABLE "forwarder_deliveries" (
	"forwarder_id" text NOT NULL,
	"delivery_id" text NOT NULL,
	"event" text NOT NULL,
	"result" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "forwarder_deliveries_forwarder_id_delivery_id_pk" PRIMARY KEY("forwarder_id","delivery_id")
);
--> statement-breakpoint
CREATE TABLE "forwarder_links" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"party_id" text,
	"endpoint_id" text NOT NULL,
	"inbound_token" text NOT NULL,
	"inbound_secret_enc" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"last_event_at" timestamp with time zone,
	"created_by_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "freight_enquiries" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"number" text NOT NULL,
	"forwarder_id" text NOT NULL,
	"po_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'REQUESTED' NOT NULL,
	"mode" text,
	"incoterms" text,
	"origin" jsonb NOT NULL,
	"destination" jsonb NOT NULL,
	"ready_date" date,
	"deliver_by" date,
	"quote_by" timestamp with time zone,
	"cargo" jsonb NOT NULL,
	"notes" text,
	"requested_by_id" text,
	"requested_by_name" text NOT NULL,
	"requested_by_email" text,
	"cancel_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "freight_invoices" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"forwarder_id" text NOT NULL,
	"number" text NOT NULL,
	"invoice_date" date NOT NULL,
	"due_date" date,
	"currency" text NOT NULL,
	"total" numeric(18, 4) NOT NULL,
	"job_ref" text,
	"enquiry_id" text,
	"transport_document_number" text,
	"po_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"file" jsonb NOT NULL,
	"supplier_invoice_id" text,
	"not_filed" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "freight_quotations" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"enquiry_id" text NOT NULL,
	"number" text NOT NULL,
	"currency" text NOT NULL,
	"valid_until" date,
	"terms" text,
	"options" jsonb NOT NULL,
	"file" jsonb,
	"status" text DEFAULT 'RECEIVED' NOT NULL,
	"accepted_option" integer,
	"accepted_by_name" text,
	"accepted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "readiness_notices" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"number" text NOT NULL,
	"po_id" text NOT NULL,
	"vendor_id" text NOT NULL,
	"status" text DEFAULT 'SUBMITTED' NOT NULL,
	"ready_date" date NOT NULL,
	"pickup" jsonb,
	"contact" jsonb,
	"packages" integer,
	"package_type" text,
	"gross_weight_kg" numeric(18, 4),
	"volume_cbm" numeric(18, 4),
	"dangerous_goods" boolean DEFAULT false NOT NULL,
	"notes" text,
	"lines" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cancelled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "transport_documents" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"forwarder_id" text NOT NULL,
	"kind" text NOT NULL,
	"number" text NOT NULL,
	"final" boolean DEFAULT false NOT NULL,
	"carrier" text,
	"vessel" text,
	"voyage" text,
	"flight_no" text,
	"port_of_loading" text,
	"port_of_discharge" text,
	"etd" date,
	"eta" date,
	"container_nos" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"job_ref" text,
	"enquiry_id" text,
	"po_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"shipment_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"file" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "forwarder_deliveries" ADD CONSTRAINT "forwarder_deliveries_forwarder_id_forwarder_links_id_fk" FOREIGN KEY ("forwarder_id") REFERENCES "public"."forwarder_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forwarder_links" ADD CONSTRAINT "forwarder_links_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forwarder_links" ADD CONSTRAINT "forwarder_links_party_id_parties_id_fk" FOREIGN KEY ("party_id") REFERENCES "public"."parties"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forwarder_links" ADD CONSTRAINT "forwarder_links_endpoint_id_webhook_endpoints_id_fk" FOREIGN KEY ("endpoint_id") REFERENCES "public"."webhook_endpoints"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "freight_enquiries" ADD CONSTRAINT "freight_enquiries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "freight_enquiries" ADD CONSTRAINT "freight_enquiries_forwarder_id_forwarder_links_id_fk" FOREIGN KEY ("forwarder_id") REFERENCES "public"."forwarder_links"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "freight_invoices" ADD CONSTRAINT "freight_invoices_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "freight_invoices" ADD CONSTRAINT "freight_invoices_forwarder_id_forwarder_links_id_fk" FOREIGN KEY ("forwarder_id") REFERENCES "public"."forwarder_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "freight_invoices" ADD CONSTRAINT "freight_invoices_enquiry_id_freight_enquiries_id_fk" FOREIGN KEY ("enquiry_id") REFERENCES "public"."freight_enquiries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "freight_invoices" ADD CONSTRAINT "freight_invoices_supplier_invoice_id_supplier_invoices_id_fk" FOREIGN KEY ("supplier_invoice_id") REFERENCES "public"."supplier_invoices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "freight_quotations" ADD CONSTRAINT "freight_quotations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "freight_quotations" ADD CONSTRAINT "freight_quotations_enquiry_id_freight_enquiries_id_fk" FOREIGN KEY ("enquiry_id") REFERENCES "public"."freight_enquiries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "readiness_notices" ADD CONSTRAINT "readiness_notices_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "readiness_notices" ADD CONSTRAINT "readiness_notices_po_id_purchase_orders_id_fk" FOREIGN KEY ("po_id") REFERENCES "public"."purchase_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "readiness_notices" ADD CONSTRAINT "readiness_notices_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport_documents" ADD CONSTRAINT "transport_documents_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport_documents" ADD CONSTRAINT "transport_documents_forwarder_id_forwarder_links_id_fk" FOREIGN KEY ("forwarder_id") REFERENCES "public"."forwarder_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport_documents" ADD CONSTRAINT "transport_documents_enquiry_id_freight_enquiries_id_fk" FOREIGN KEY ("enquiry_id") REFERENCES "public"."freight_enquiries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "forwarder_links_token_uq" ON "forwarder_links" USING btree ("inbound_token");--> statement-breakpoint
CREATE INDEX "forwarder_links_tenant_idx" ON "forwarder_links" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "freight_enquiry_number_uq" ON "freight_enquiries" USING btree ("tenant_id","number");--> statement-breakpoint
CREATE INDEX "freight_enquiry_tenant_idx" ON "freight_enquiries" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "freight_invoice_uq" ON "freight_invoices" USING btree ("tenant_id","forwarder_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "freight_quotation_uq" ON "freight_quotations" USING btree ("enquiry_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "readiness_number_uq" ON "readiness_notices" USING btree ("tenant_id","number");--> statement-breakpoint
CREATE INDEX "readiness_po_idx" ON "readiness_notices" USING btree ("po_id");--> statement-breakpoint
CREATE UNIQUE INDEX "transport_document_uq" ON "transport_documents" USING btree ("tenant_id","forwarder_id","number");--> statement-breakpoint
CREATE INDEX "transport_document_tenant_idx" ON "transport_documents" USING btree ("tenant_id");