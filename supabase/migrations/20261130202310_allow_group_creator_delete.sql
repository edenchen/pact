-- Existing foreign keys cascade to pacts, memberships, and check ins.
create policy "Group creators can delete their groups"
on public.orgs
for delete
to authenticated
using ((select auth.uid()) = created_by);
