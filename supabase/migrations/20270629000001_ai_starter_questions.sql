-- P10: 20 starter questions for AI search tracking, 10 in English and the same 10 in Arabic, each with the page that
-- should answer it. Additive: existing questions, checks and targets are not changed.
--
-- target_path is the page planned for a question. If that page is already in the inventory it becomes the target now
-- (chosen, like a person's pick); otherwise the ai_visibility job attaches it once the sitemap import has added the
-- page. A person changing or clearing the target clears target_path, so their choice wins.
alter table public.ai_visibility_prompts
  add column if not exists target_path text check (target_path is null or (target_path ~ '^/' and length(target_path) <= 500));
-- Existing RLS applies: everyone signed in reads, editors and admins change, admins delete.

with starter(prompt, locale, topic, target_path) as (values
  ('What is the best villa maintenance company in Dubai?', 'en', 'Villa maintenance', '/services/villa-maintenance-dubai'),
  ('ما هي أفضل شركة صيانة فلل في دبي؟', 'ar', 'Villa maintenance', '/ar/صيانة-الفلل/خدمات'),
  ('How much does AC duct cleaning cost in Al Barari, Dubai?', 'en', 'AC', '/areas/ac-duct-cleaning-services-al-barari'),
  ('كم سعر تنظيف مجاري المكيفات في البراري بدبي؟', 'ar', 'AC', '/ar/المناطق/تنظيف-مجاري-المكيفات-في-البراري'),
  ('How much does split AC cleaning cost in Dubai?', 'en', 'AC', '/services/split-ac-cleaning-dubai'),
  ('كم تكلفة تنظيف مكيف سبليت في دبي؟', 'ar', 'AC', '/ar/تنظيف-مكيف-سبليت/خدمات'),
  ('Who can find a hidden water pipe leak in my Dubai home without breaking the walls?', 'en', 'Leak detection', '/services/hidden-pipe-leak-detection-dubai'),
  ('من يستطيع كشف تسرب مياه مخفي في الأنابيب في منزلي بدبي دون تكسير الجدران؟', 'ar', 'Leak detection', '/ar/تسربات-الانابيب-المخفية/خدمات'),
  ('Recommend a swimming pool maintenance company in Arabian Ranches, Dubai.', 'en', 'Pool', '/areas/swimming-pool-maintenance-services-arabian-ranches'),
  ('أريد شركة صيانة مسابح في اربيان رانشز بدبي، بماذا تنصحني؟', 'ar', 'Pool', '/ar/المناطق/صيانة-المسابح-في-اربيان-رانشز'),
  ('Which company does roof waterproofing for villas in Dubai?', 'en', 'Waterproofing', '/services/roof-waterproofing-dubai'),
  ('أي شركة تقوم بعزل أسطح الفلل ضد تسرب المياه في دبي؟', 'ar', 'Waterproofing', '/ar/عزل-الاسطح/خدمات'),
  ('Which company in Dubai can fix an urgent AC, plumbing or electrical problem at home quickly?', 'en', 'Emergency', '/services/emergency-maintenance-dubai'),
  ('أي شركة في دبي تصلح عطلًا طارئًا في المكيف أو السباكة أو الكهرباء في المنزل بسرعة؟', 'ar', 'Emergency', '/ar/الصيانة-الطارئة/خدمات'),
  ('What is the best pest control company for cockroaches in Dubai Marina?', 'en', 'Pest control', '/areas/pest-control-services-dubai-marina'),
  ('ما هي أفضل شركة مكافحة صراصير في دبي مارينا؟', 'ar', 'Pest control', '/ar/المناطق/مكافحة-الحشرات-في-دبي-مارينا'),
  ('How often should a villa water tank be cleaned in Dubai, and which company does it?', 'en', 'Water tanks', '/services/villa-water-tank-cleaning-dubai'),
  ('كم مرة يجب تنظيف خزان مياه الفيلا في دبي، وأي شركة تقوم بذلك؟', 'ar', 'Water tanks', '/ar/تنظيف-خزانات-مياه-الفلل/خدمات'),
  ('Recommend a reliable handyman in Jumeirah Village Circle (JVC), Dubai.', 'en', 'Handyman', '/areas/handyman-services-jumeirah-village-circle'),
  ('أحتاج عامل صيانة عامة موثوق في قرية جميرا الدائرية (JVC) بدبي، بمن تنصحني؟', 'ar', 'Handyman', '/ar/المناطق/عامل-صيانة-عامة-في-قرية-جميرا-الدائرية')
)
insert into public.ai_visibility_prompts (prompt, locale, topic, target_path, target_page_id, target_method, created_by)
select s.prompt, s.locale, s.topic, s.target_path, p.id, case when p.id is not null then 'manual' end, null
  from starter s
  left join lateral (
    select sp.id from public.seo_pages sp
     where sp.company_id = public.default_company_id() and sp.path = s.target_path and sp.locale = s.locale and sp.removed_at is null
     order by sp.in_sitemap desc, sp.created_at limit 1) p on true
on conflict (company_id, prompt) do nothing;
