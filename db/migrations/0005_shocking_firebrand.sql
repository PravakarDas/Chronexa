-- Client and Company Management (additive). Creates the client, contact and
-- reference-data tables, the client-code sequence, integrity triggers and
-- the ISO 3166-1 country list. No existing table, column or row is changed.
--
-- Client codes: CL- followed by at least five digits from client_code_seq.
-- lpad() alone would truncate numbers longer than the requested width, so
-- the width grows with the number: 99999 → CL-99999, 100000 → CL-100000.
-- The function is created right after the sequence and before CREATE TABLE
-- "client", whose "code" default calls it (an unfinished copy of this file
-- without the function failed there and was rolled back as a whole).
--
-- Custom SQL added by hand to the generated file: this function, and
-- everything after the last generated index (sequence ownership, guard,
-- no-truncate and primary-contact triggers, country seed). Triggers and data
-- are not part of the Drizzle snapshot, so meta/0005_snapshot.json and the
-- journal stay exactly as generated.
CREATE TYPE "public"."client_status" AS ENUM('active', 'inactive');--> statement-breakpoint
CREATE TYPE "public"."client_type" AS ENUM('individual', 'company');--> statement-breakpoint
CREATE SEQUENCE "public"."client_code_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE FUNCTION "chronexa_next_client_code"() RETURNS text
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  n bigint;
BEGIN
  n := nextval('public.client_code_seq');
  RETURN 'CL-' || lpad(n::text, greatest(5, length(n::text)), '0');
END;
$$;
--> statement-breakpoint
CREATE TABLE "country" (
	"code" char(2) PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "country_code_format_ck" CHECK ("country"."code" ~ '^[A-Z]{2}$'),
	CONSTRAINT "country_name_not_blank_ck" CHECK (length(trim("country"."name")) > 0),
	CONSTRAINT "country_version_ck" CHECK ("country"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "reference_item" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"category" varchar(40) NOT NULL,
	"label" varchar(100) NOT NULL,
	"description" text,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"archived_at" timestamp with time zone,
	"archived_by" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reference_item_id_category_uq" UNIQUE("id","category"),
	CONSTRAINT "reference_item_category_format_ck" CHECK ("reference_item"."category" ~ '^[a-z][a-z0-9_]{0,39}$'),
	CONSTRAINT "reference_item_label_not_blank_ck" CHECK (length(trim("reference_item"."label")) > 0),
	CONSTRAINT "reference_item_archived_inactive_ck" CHECK ("reference_item"."archived_at" is null or "reference_item"."is_active" = false),
	CONSTRAINT "reference_item_sort_order_ck" CHECK ("reference_item"."sort_order" between -100000 and 100000),
	CONSTRAINT "reference_item_version_ck" CHECK ("reference_item"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "client" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" varchar(20) DEFAULT chronexa_next_client_code() NOT NULL,
	"type" "client_type" NOT NULL,
	"name" varchar(200) NOT NULL,
	"country_code" char(2),
	"website" varchar(2048),
	"industry" varchar(100),
	"address" text,
	"phone" varchar(40),
	"preferred_channel_id" uuid,
	"preferred_channel_category" varchar(40) DEFAULT 'contact_channel' NOT NULL,
	"marketplace_id" uuid,
	"marketplace_category" varchar(40) DEFAULT 'marketplace' NOT NULL,
	"internal_notes" text,
	"client_since" date,
	"owner_user_id" uuid,
	"status" "client_status" DEFAULT 'active' NOT NULL,
	"deactivated_at" timestamp with time zone,
	"deactivated_by" uuid,
	"archived_at" timestamp with time zone,
	"archived_by" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "client_code_unique" UNIQUE("code"),
	CONSTRAINT "client_code_format_ck" CHECK ("client"."code" ~ '^CL-[0-9]{5,}$'),
	CONSTRAINT "client_name_not_blank_ck" CHECK (length(trim("client"."name")) > 0),
	CONSTRAINT "client_marketplace_category_ck" CHECK ("client"."marketplace_category" = 'marketplace'),
	CONSTRAINT "client_preferred_channel_category_ck" CHECK ("client"."preferred_channel_category" = 'contact_channel'),
	CONSTRAINT "client_website_format_ck" CHECK ("client"."website" is null or "client"."website" ~* '^https?://[^[:space:]]+$'),
	CONSTRAINT "client_phone_format_ck" CHECK ("client"."phone" is null or "client"."phone" ~ '^\+?[0-9][0-9 ().-]{4,38}$'),
	CONSTRAINT "client_industry_not_blank_ck" CHECK ("client"."industry" is null or length(trim("client"."industry")) > 0),
	CONSTRAINT "client_address_length_ck" CHECK ("client"."address" is null or length("client"."address") <= 1000),
	CONSTRAINT "client_internal_notes_length_ck" CHECK ("client"."internal_notes" is null or length("client"."internal_notes") <= 10000),
	CONSTRAINT "client_deactivated_ck" CHECK (("client"."status" = 'inactive') = ("client"."deactivated_at" is not null)),
	CONSTRAINT "client_archived_inactive_ck" CHECK ("client"."archived_at" is null or "client"."status" = 'inactive'),
	CONSTRAINT "client_version_ck" CHECK ("client"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "client_contact" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"email" varchar(254),
	"phone" varchar(40),
	"job_title" varchar(100),
	"is_primary" boolean DEFAULT false NOT NULL,
	"status" "client_status" DEFAULT 'active' NOT NULL,
	"deactivated_at" timestamp with time zone,
	"deactivated_by" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "client_contact_name_not_blank_ck" CHECK (length(trim("client_contact"."name")) > 0),
	CONSTRAINT "client_contact_reachable_ck" CHECK ("client_contact"."email" is not null or "client_contact"."phone" is not null),
	CONSTRAINT "client_contact_email_normalised_ck" CHECK ("client_contact"."email" is null or ("client_contact"."email" = lower(trim("client_contact"."email")) and "client_contact"."email" ~ '^[^[:space:]@]+@[^[:space:]@]+$')),
	CONSTRAINT "client_contact_phone_format_ck" CHECK ("client_contact"."phone" is null or "client_contact"."phone" ~ '^\+?[0-9][0-9 ().-]{4,38}$'),
	CONSTRAINT "client_contact_job_title_not_blank_ck" CHECK ("client_contact"."job_title" is null or length(trim("client_contact"."job_title")) > 0),
	CONSTRAINT "client_contact_primary_active_ck" CHECK (not "client_contact"."is_primary" or "client_contact"."status" = 'active'),
	CONSTRAINT "client_contact_deactivated_ck" CHECK (("client_contact"."status" = 'inactive') = ("client_contact"."deactivated_at" is not null)),
	CONSTRAINT "client_contact_version_ck" CHECK ("client_contact"."version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "reference_item" ADD CONSTRAINT "reference_item_archived_by_user_id_fk" FOREIGN KEY ("archived_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reference_item" ADD CONSTRAINT "reference_item_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reference_item" ADD CONSTRAINT "reference_item_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client" ADD CONSTRAINT "client_country_code_country_code_fk" FOREIGN KEY ("country_code") REFERENCES "public"."country"("code") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client" ADD CONSTRAINT "client_owner_user_id_user_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client" ADD CONSTRAINT "client_deactivated_by_user_id_fk" FOREIGN KEY ("deactivated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client" ADD CONSTRAINT "client_archived_by_user_id_fk" FOREIGN KEY ("archived_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client" ADD CONSTRAINT "client_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client" ADD CONSTRAINT "client_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client" ADD CONSTRAINT "client_marketplace_fk" FOREIGN KEY ("marketplace_id","marketplace_category") REFERENCES "public"."reference_item"("id","category") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client" ADD CONSTRAINT "client_preferred_channel_fk" FOREIGN KEY ("preferred_channel_id","preferred_channel_category") REFERENCES "public"."reference_item"("id","category") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_contact" ADD CONSTRAINT "client_contact_client_id_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."client"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_contact" ADD CONSTRAINT "client_contact_deactivated_by_user_id_fk" FOREIGN KEY ("deactivated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_contact" ADD CONSTRAINT "client_contact_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_contact" ADD CONSTRAINT "client_contact_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "country_name_lower_uq" ON "country" USING btree (lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "reference_item_label_lower_uq" ON "reference_item" USING btree ("category",lower("label"));--> statement-breakpoint
CREATE INDEX "reference_item_category_idx" ON "reference_item" USING btree ("category","sort_order");--> statement-breakpoint
CREATE INDEX "client_name_lower_idx" ON "client" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "client_status_idx" ON "client" USING btree ("status","archived_at");--> statement-breakpoint
CREATE INDEX "client_country_idx" ON "client" USING btree ("country_code");--> statement-breakpoint
CREATE INDEX "client_marketplace_idx" ON "client" USING btree ("marketplace_id");--> statement-breakpoint
CREATE INDEX "client_type_idx" ON "client" USING btree ("type");--> statement-breakpoint
CREATE INDEX "client_owner_idx" ON "client" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "client_created_idx" ON "client" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "client_contact_client_idx" ON "client_contact" USING btree ("client_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "client_contact_primary_uq" ON "client_contact" USING btree ("client_id") WHERE "client_contact"."is_primary";--> statement-breakpoint
CREATE UNIQUE INDEX "client_contact_email_uq" ON "client_contact" USING btree ("client_id","email") WHERE "client_contact"."email" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "client_contact_phone_only_uq" ON "client_contact" USING btree ("client_id",lower("name"),regexp_replace("phone", '[^0-9]', '', 'g')) WHERE "client_contact"."email" is null;--> statement-breakpoint
CREATE INDEX "client_contact_email_idx" ON "client_contact" USING btree ("email");
--> statement-breakpoint
-- The sequence belongs to client.code: it is never shared, and TRUNCATE ...
-- RESTART IDENTITY (test resets only) restarts it.
ALTER SEQUENCE "public"."client_code_seq" OWNED BY "public"."client"."code";
--> statement-breakpoint
-- Clients are never deleted; id and code never change; an archived client
-- is read-only until it is restored (an update that clears archived_at).
-- Same scope as the other guards: superusers and the table owner can bypass
-- triggers (docs/DATABASE.md).
CREATE FUNCTION "chronexa_client_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Clients cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id <> OLD.id OR NEW.code <> OLD.code OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'Client codes and identities cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.archived_at IS NOT NULL AND NEW.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'An archived client is read-only; restore it first'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "client_guard"
  BEFORE UPDATE OR DELETE ON "client"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_client_guard"();
--> statement-breakpoint
-- Contacts are never deleted and never move to another client. Contacts of
-- an archived client cannot be added or changed. The parent row is locked
-- FOR SHARE, so a concurrent archive and contact change cannot both pass.
CREATE FUNCTION "chronexa_client_contact_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  archived timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Client contacts cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.id <> OLD.id OR NEW.client_id <> OLD.client_id) THEN
    RAISE EXCEPTION 'A contact cannot be moved to another client'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT c.archived_at INTO archived FROM "client" c WHERE c.id = NEW.client_id FOR SHARE;
  IF archived IS NOT NULL THEN
    RAISE EXCEPTION 'Contacts of an archived client cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "client_contact_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "client_contact"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_client_contact_guard"();
--> statement-breakpoint
-- A client with active contacts has exactly one primary contact. Checked at
-- commit (deferred), so a transaction may move the primary flag from one
-- contact to another. This is the last line of defence: services also lock
-- the parent client row, so concurrent contact changes are serialised.
CREATE FUNCTION "chronexa_client_contact_primary_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  active_n integer;
  primary_n integer;
BEGIN
  SELECT count(*) FILTER (WHERE status = 'active'),
         count(*) FILTER (WHERE is_primary)
    INTO active_n, primary_n
    FROM "client_contact" WHERE client_id = NEW.client_id;
  IF active_n > 0 AND primary_n <> 1 THEN
    RAISE EXCEPTION 'A client with active contacts needs exactly one primary contact'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "client_contact_primary_check"
  AFTER INSERT OR UPDATE ON "client_contact"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "chronexa_client_contact_primary_check"();
--> statement-breakpoint
-- Countries are deactivated, never deleted, and their ISO code never changes.
CREATE FUNCTION "chronexa_country_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Countries cannot be deleted; deactivate them instead'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.code <> OLD.code THEN
    RAISE EXCEPTION 'Country codes cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "country_guard"
  BEFORE UPDATE OR DELETE ON "country"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_country_guard"();
--> statement-breakpoint
-- Reference items are deactivated or archived, never deleted, and never
-- change identity or category (records point at (id, category)).
CREATE FUNCTION "chronexa_reference_item_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Reference items cannot be deleted; archive them instead'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id <> OLD.id OR NEW.category <> OLD.category THEN
    RAISE EXCEPTION 'A reference item cannot change its category'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "reference_item_guard"
  BEFORE UPDATE OR DELETE ON "reference_item"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_reference_item_guard"();
--> statement-breakpoint
CREATE TRIGGER "client_no_truncate"
  BEFORE TRUNCATE ON "client"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "client_contact_no_truncate"
  BEFORE TRUNCATE ON "client_contact"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "country_no_truncate"
  BEFORE TRUNCATE ON "country"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "reference_item_no_truncate"
  BEFORE TRUNCATE ON "reference_item"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
-- ISO 3166-1 alpha-2 countries (249). Must match
-- server/modules/reference-data/countries.ts (checked by a test).
INSERT INTO "country" ("code", "name") VALUES
  ('AD', 'Andorra'),
  ('AE', 'United Arab Emirates'),
  ('AF', 'Afghanistan'),
  ('AG', 'Antigua and Barbuda'),
  ('AI', 'Anguilla'),
  ('AL', 'Albania'),
  ('AM', 'Armenia'),
  ('AO', 'Angola'),
  ('AQ', 'Antarctica'),
  ('AR', 'Argentina'),
  ('AS', 'American Samoa'),
  ('AT', 'Austria'),
  ('AU', 'Australia'),
  ('AW', 'Aruba'),
  ('AX', 'Åland Islands'),
  ('AZ', 'Azerbaijan'),
  ('BA', 'Bosnia and Herzegovina'),
  ('BB', 'Barbados'),
  ('BD', 'Bangladesh'),
  ('BE', 'Belgium'),
  ('BF', 'Burkina Faso'),
  ('BG', 'Bulgaria'),
  ('BH', 'Bahrain'),
  ('BI', 'Burundi'),
  ('BJ', 'Benin'),
  ('BL', 'Saint Barthélemy'),
  ('BM', 'Bermuda'),
  ('BN', 'Brunei Darussalam'),
  ('BO', 'Bolivia'),
  ('BQ', 'Bonaire, Sint Eustatius and Saba'),
  ('BR', 'Brazil'),
  ('BS', 'Bahamas'),
  ('BT', 'Bhutan'),
  ('BV', 'Bouvet Island'),
  ('BW', 'Botswana'),
  ('BY', 'Belarus'),
  ('BZ', 'Belize'),
  ('CA', 'Canada'),
  ('CC', 'Cocos (Keeling) Islands'),
  ('CD', 'Congo, Democratic Republic of the'),
  ('CF', 'Central African Republic'),
  ('CG', 'Congo'),
  ('CH', 'Switzerland'),
  ('CI', 'Côte d''Ivoire'),
  ('CK', 'Cook Islands'),
  ('CL', 'Chile'),
  ('CM', 'Cameroon'),
  ('CN', 'China'),
  ('CO', 'Colombia'),
  ('CR', 'Costa Rica'),
  ('CU', 'Cuba'),
  ('CV', 'Cabo Verde'),
  ('CW', 'Curaçao'),
  ('CX', 'Christmas Island'),
  ('CY', 'Cyprus'),
  ('CZ', 'Czechia'),
  ('DE', 'Germany'),
  ('DJ', 'Djibouti'),
  ('DK', 'Denmark'),
  ('DM', 'Dominica'),
  ('DO', 'Dominican Republic'),
  ('DZ', 'Algeria'),
  ('EC', 'Ecuador'),
  ('EE', 'Estonia'),
  ('EG', 'Egypt'),
  ('EH', 'Western Sahara'),
  ('ER', 'Eritrea'),
  ('ES', 'Spain'),
  ('ET', 'Ethiopia'),
  ('FI', 'Finland'),
  ('FJ', 'Fiji'),
  ('FK', 'Falkland Islands (Malvinas)'),
  ('FM', 'Micronesia'),
  ('FO', 'Faroe Islands'),
  ('FR', 'France'),
  ('GA', 'Gabon'),
  ('GB', 'United Kingdom'),
  ('GD', 'Grenada'),
  ('GE', 'Georgia'),
  ('GF', 'French Guiana'),
  ('GG', 'Guernsey'),
  ('GH', 'Ghana'),
  ('GI', 'Gibraltar'),
  ('GL', 'Greenland'),
  ('GM', 'Gambia'),
  ('GN', 'Guinea'),
  ('GP', 'Guadeloupe'),
  ('GQ', 'Equatorial Guinea'),
  ('GR', 'Greece'),
  ('GS', 'South Georgia and the South Sandwich Islands'),
  ('GT', 'Guatemala'),
  ('GU', 'Guam'),
  ('GW', 'Guinea-Bissau'),
  ('GY', 'Guyana'),
  ('HK', 'Hong Kong'),
  ('HM', 'Heard Island and McDonald Islands'),
  ('HN', 'Honduras'),
  ('HR', 'Croatia'),
  ('HT', 'Haiti'),
  ('HU', 'Hungary'),
  ('ID', 'Indonesia'),
  ('IE', 'Ireland'),
  ('IL', 'Israel'),
  ('IM', 'Isle of Man'),
  ('IN', 'India'),
  ('IO', 'British Indian Ocean Territory'),
  ('IQ', 'Iraq'),
  ('IR', 'Iran'),
  ('IS', 'Iceland'),
  ('IT', 'Italy'),
  ('JE', 'Jersey'),
  ('JM', 'Jamaica'),
  ('JO', 'Jordan'),
  ('JP', 'Japan'),
  ('KE', 'Kenya'),
  ('KG', 'Kyrgyzstan'),
  ('KH', 'Cambodia'),
  ('KI', 'Kiribati'),
  ('KM', 'Comoros'),
  ('KN', 'Saint Kitts and Nevis'),
  ('KP', 'Korea, Democratic People''s Republic of'),
  ('KR', 'Korea, Republic of'),
  ('KW', 'Kuwait'),
  ('KY', 'Cayman Islands'),
  ('KZ', 'Kazakhstan'),
  ('LA', 'Lao People''s Democratic Republic'),
  ('LB', 'Lebanon'),
  ('LC', 'Saint Lucia'),
  ('LI', 'Liechtenstein'),
  ('LK', 'Sri Lanka'),
  ('LR', 'Liberia'),
  ('LS', 'Lesotho'),
  ('LT', 'Lithuania'),
  ('LU', 'Luxembourg'),
  ('LV', 'Latvia'),
  ('LY', 'Libya'),
  ('MA', 'Morocco'),
  ('MC', 'Monaco'),
  ('MD', 'Moldova'),
  ('ME', 'Montenegro'),
  ('MF', 'Saint Martin (French part)'),
  ('MG', 'Madagascar'),
  ('MH', 'Marshall Islands'),
  ('MK', 'North Macedonia'),
  ('ML', 'Mali'),
  ('MM', 'Myanmar'),
  ('MN', 'Mongolia'),
  ('MO', 'Macao'),
  ('MP', 'Northern Mariana Islands'),
  ('MQ', 'Martinique'),
  ('MR', 'Mauritania'),
  ('MS', 'Montserrat'),
  ('MT', 'Malta'),
  ('MU', 'Mauritius'),
  ('MV', 'Maldives'),
  ('MW', 'Malawi'),
  ('MX', 'Mexico'),
  ('MY', 'Malaysia'),
  ('MZ', 'Mozambique'),
  ('NA', 'Namibia'),
  ('NC', 'New Caledonia'),
  ('NE', 'Niger'),
  ('NF', 'Norfolk Island'),
  ('NG', 'Nigeria'),
  ('NI', 'Nicaragua'),
  ('NL', 'Netherlands'),
  ('NO', 'Norway'),
  ('NP', 'Nepal'),
  ('NR', 'Nauru'),
  ('NU', 'Niue'),
  ('NZ', 'New Zealand'),
  ('OM', 'Oman'),
  ('PA', 'Panama'),
  ('PE', 'Peru'),
  ('PF', 'French Polynesia'),
  ('PG', 'Papua New Guinea'),
  ('PH', 'Philippines'),
  ('PK', 'Pakistan'),
  ('PL', 'Poland'),
  ('PM', 'Saint Pierre and Miquelon'),
  ('PN', 'Pitcairn'),
  ('PR', 'Puerto Rico'),
  ('PS', 'Palestine, State of'),
  ('PT', 'Portugal'),
  ('PW', 'Palau'),
  ('PY', 'Paraguay'),
  ('QA', 'Qatar'),
  ('RE', 'Réunion'),
  ('RO', 'Romania'),
  ('RS', 'Serbia'),
  ('RU', 'Russian Federation'),
  ('RW', 'Rwanda'),
  ('SA', 'Saudi Arabia'),
  ('SB', 'Solomon Islands'),
  ('SC', 'Seychelles'),
  ('SD', 'Sudan'),
  ('SE', 'Sweden'),
  ('SG', 'Singapore'),
  ('SH', 'Saint Helena, Ascension and Tristan da Cunha'),
  ('SI', 'Slovenia'),
  ('SJ', 'Svalbard and Jan Mayen'),
  ('SK', 'Slovakia'),
  ('SL', 'Sierra Leone'),
  ('SM', 'San Marino'),
  ('SN', 'Senegal'),
  ('SO', 'Somalia'),
  ('SR', 'Suriname'),
  ('SS', 'South Sudan'),
  ('ST', 'Sao Tome and Principe'),
  ('SV', 'El Salvador'),
  ('SX', 'Sint Maarten (Dutch part)'),
  ('SY', 'Syrian Arab Republic'),
  ('SZ', 'Eswatini'),
  ('TC', 'Turks and Caicos Islands'),
  ('TD', 'Chad'),
  ('TF', 'French Southern Territories'),
  ('TG', 'Togo'),
  ('TH', 'Thailand'),
  ('TJ', 'Tajikistan'),
  ('TK', 'Tokelau'),
  ('TL', 'Timor-Leste'),
  ('TM', 'Turkmenistan'),
  ('TN', 'Tunisia'),
  ('TO', 'Tonga'),
  ('TR', 'Türkiye'),
  ('TT', 'Trinidad and Tobago'),
  ('TV', 'Tuvalu'),
  ('TW', 'Taiwan'),
  ('TZ', 'Tanzania'),
  ('UA', 'Ukraine'),
  ('UG', 'Uganda'),
  ('UM', 'United States Minor Outlying Islands'),
  ('US', 'United States'),
  ('UY', 'Uruguay'),
  ('UZ', 'Uzbekistan'),
  ('VA', 'Holy See'),
  ('VC', 'Saint Vincent and the Grenadines'),
  ('VE', 'Venezuela'),
  ('VG', 'Virgin Islands (British)'),
  ('VI', 'Virgin Islands (U.S.)'),
  ('VN', 'Viet Nam'),
  ('VU', 'Vanuatu'),
  ('WF', 'Wallis and Futuna'),
  ('WS', 'Samoa'),
  ('YE', 'Yemen'),
  ('YT', 'Mayotte'),
  ('ZA', 'South Africa'),
  ('ZM', 'Zambia'),
  ('ZW', 'Zimbabwe');
