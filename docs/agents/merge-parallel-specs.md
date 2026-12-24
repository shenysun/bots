# Merging Parallel Spec Branches

When multiple spec worktrees branch from `main` in parallel, merge them one by one into `main` (lowest conflict surface first):

1. **Merge `main` into the spec worktree first** so `main` stays clean during conflict resolution:
   ```sh
   git -C "$WORKTREE" merge main --no-commit
   ```
2. **Renumber colliding Drizzle migrations** (when both `main` and the branch added the same `NNNN_*` index):
   ```sh
   git -C "$WORKTREE" checkout --theirs -- apps/server/drizzle/meta/
   rm -f "$WORKTREE"/apps/server/drizzle/<old-colliding-file>.sql
   pnpm --dir "$WORKTREE/apps/server" exec drizzle-kit generate --name <migration_name>
   ```
   Grep for any hardcoded reference to the old migration filename before committing.
3. **Ensure unique ADR numbers** in `docs/adr/NNNN-*.md` (enforced by `pnpm lint`).
4. **Verify & commit with trailer**:
   ```sh
   cd "$WORKTREE" && pnpm install --frozen-lockfile && pnpm check
   git -C "$WORKTREE" add -A
   git -C "$WORKTREE" commit -m "Merge branch 'main' into <branch>" -m "Verified-By: check"
   git -C "$MAIN_REPO" merge --no-ff <branch> -m "Merge spec #<N>: <title> (#<N>)" -m "Verified-By: check"
   ```
