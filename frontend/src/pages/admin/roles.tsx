import { useEffect, useState, useCallback } from "react"
import { api } from "@/lib/api-client"
import { apiCache } from "@/lib/api-cache"
import { useToast } from "@/components/ui/use-toast"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { DataTable, type Column } from "@/components/ui/data-table"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import type { RoleResponse, PermissionResponse } from "@/types/api"
import { formatDate } from "@/lib/utils"
import { Loader2, Plus, Shield, Trash2 } from "lucide-react"

export default function AdminRolesPage() {
  const [roles, setRoles] = useState<RoleResponse[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [isLoading, setIsLoading] = useState(true)
  const [createDialogOpen, setCreateDialogOpen] = useState(false)
  const [editDialogOpen, setEditDialogOpen] = useState(false)
  const [selectedRole, setSelectedRole] = useState<RoleResponse | null>(null)
  const [deleteRoleTarget, setDeleteRoleTarget] = useState<RoleResponse | null>(null)
  const [isDeletingRole, setIsDeletingRole] = useState(false)
  const [permissions, setPermissions] = useState<PermissionResponse[]>([])
  const [selectedPermissionIds, setSelectedPermissionIds] = useState<number[]>([])
  const [newRoleName, setNewRoleName] = useState("")
  const [newRoleDesc, setNewRoleDesc] = useState("")
  const [editRoleName, setEditRoleName] = useState("")
  const [editRoleDesc, setEditRoleDesc] = useState("")
  const [isSubmitting, setIsSubmitting] = useState(false)
  const { toast } = useToast()

  const perPage = 20

  const fetchRoles = useCallback(async (forceFresh = false) => {
    const cacheKey = `roles:page=${page}`
    try {
      const { data } = await apiCache.swr(
        cacheKey,
        () => api.listRoles({ page, per_page: perPage }),
        {
          ttlMs: 45000,
          forceFresh,
          onRevalidate: (fresh) => {
            setRoles(fresh.roles)
            setTotal(fresh.total)
          },
        }
      )
      setRoles(data.roles)
      setTotal(data.total)
      setIsLoading(false)
    } catch (err: unknown) {
      const error = err as { detail?: string }
      toast({ title: "Error", description: error.detail || "Failed to load roles", variant: "destructive" })
      setIsLoading(false)
    }
  }, [page, perPage, toast])

  useEffect(() => { fetchRoles() }, [fetchRoles])

  const fetchPermissions = async () => {
    try {
      const { data } = await apiCache.swr("permissions:all", () => api.listPermissions(), {
        ttlMs: 60000,
        onRevalidate: (fresh) => setPermissions(fresh.permissions),
      })
      setPermissions(data.permissions)
    } catch {
      toast({ title: "Error", description: "Failed to load permissions", variant: "destructive" })
    }
  }

  const handleCreateRole = async () => {
    if (!newRoleName.trim()) return
    setIsSubmitting(true)
    try {
      await api.createRole({
        name: newRoleName.trim(),
        description: newRoleDesc.trim() || undefined,
        permission_ids: selectedPermissionIds.length > 0 ? selectedPermissionIds : undefined,
      })
      apiCache.invalidate("roles")
      toast({ title: "Role created", variant: "success" })
      setCreateDialogOpen(false)
      setNewRoleName("")
      setNewRoleDesc("")
      setSelectedPermissionIds([])
      fetchRoles(true)
    } catch (err: unknown) {
      const error = err as { detail?: string }
      toast({ title: "Error", description: error.detail || "Failed to create role", variant: "destructive" })
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleUpdateRole = async () => {
    if (!selectedRole || !editRoleName.trim()) return
    setIsSubmitting(true)
    try {
      await api.updateRole(selectedRole.id, {
        name: editRoleName.trim(),
        description: editRoleDesc.trim() || undefined,
        permission_ids: selectedPermissionIds,
      })
      apiCache.invalidate("roles")
      toast({ title: "Role updated", variant: "success" })
      setEditDialogOpen(false)
      setSelectedRole(null)
      fetchRoles(true)
    } catch (err: unknown) {
      const error = err as { detail?: string }
      toast({ title: "Error", description: error.detail || "Failed to update role", variant: "destructive" })
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleDeleteRole = async () => {
    if (!deleteRoleTarget) return
    if (deleteRoleTarget.is_system) {
      toast({ title: "Cannot delete system role", variant: "destructive" })
      return
    }
    setIsDeletingRole(true)
    try {
      await api.deleteRole(deleteRoleTarget.id)
      apiCache.invalidate("roles")
      toast({ title: "Role deleted", variant: "success" })
      setDeleteRoleTarget(null)
      fetchRoles(true)
    } catch (err: unknown) {
      const error = err as { detail?: string }
      toast({ title: "Error", description: error.detail || "Failed to delete role", variant: "destructive" })
    } finally {
      setIsDeletingRole(false)
    }
  }

  const openEditDialog = async (role: RoleResponse) => {
    setSelectedRole(role)
    setEditRoleName(role.name)
    setEditRoleDesc(role.description || "")
    setSelectedPermissionIds(role.permissions.map((p) => p.id))
    await fetchPermissions()
    setEditDialogOpen(true)
  }

  const openCreateDialog = async () => {
    setNewRoleName("")
    setNewRoleDesc("")
    setSelectedPermissionIds([])
    await fetchPermissions()
    setCreateDialogOpen(true)
  }

  const togglePermission = (permissionId: number) => {
    setSelectedPermissionIds((prev) =>
      prev.includes(permissionId)
        ? prev.filter((id) => id !== permissionId)
        : [...prev, permissionId]
    )
  }

  const columns: Column<RoleResponse>[] = [
    {
      key: "name",
      header: "Role",
      cell: (role) => (
        <div className="flex items-center gap-3">
          <div className={`flex h-9 w-9 items-center justify-center rounded-lg ${
            role.name === "SuperAdmin"
              ? "bg-purple-500/10 text-purple-700 dark:text-purple-400"
              : role.name === "Admin"
              ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
              : role.name === "Analyst"
              ? "bg-blue-500/10 text-blue-700 dark:text-blue-400"
              : "bg-primary/10 text-primary"
          }`}>
            <Shield className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <p className="font-medium">{role.name}</p>
              {role.name === "SuperAdmin" && (
                <Badge variant="outline" className="text-[10px] py-0 px-1.5 bg-purple-500/10 text-purple-700 border-purple-200">
                  Owner
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">{role.description}</p>
          </div>
        </div>
      ),
    },
    {
      key: "type",
      header: "Type",
      cell: (role) => (
        <Badge variant={role.is_system ? "secondary" : "outline"} className="text-xs">
          {role.is_system ? "System" : "Custom"}
        </Badge>
      ),
    },
    {
      key: "permissions",
      header: "Permissions",
      cell: (role) => (
        <span className="text-sm text-muted-foreground">
          {role.permissions.length} permission{role.permissions.length !== 1 ? "s" : ""}
        </span>
      ),
    },
    {
      key: "users",
      header: "Users",
      cell: (role) => (
        <span className="text-sm font-medium">{role.user_count}</span>
      ),
    },
    {
      key: "created_at",
      header: "Created",
      cell: (role) => <span className="text-sm text-muted-foreground">{formatDate(role.created_at)}</span>,
    },
    {
      key: "actions",
      header: "",
      cell: (role) => (
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => openEditDialog(role)}>
            Edit
          </Button>
          {!role.is_system && (
            <Button
              variant="ghost"
              size="icon"
              className="text-destructive"
              title="Delete role"
              onClick={() => setDeleteRoleTarget(role)}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          )}
        </div>
      ),
    },
  ]

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Roles</h1>
          <p className="text-muted-foreground">Manage roles and permissions</p>
        </div>
        <Button onClick={openCreateDialog}>
          <Plus className="mr-2 h-4 w-4" />
          Create Role
        </Button>
      </div>

      <Card>
        <CardContent className="pt-6">
          <DataTable
            columns={columns}
            data={roles}
            total={total}
            page={page}
            perPage={perPage}
            onPageChange={setPage}
            isLoading={isLoading}
          />
        </CardContent>
      </Card>

      <Dialog open={createDialogOpen} onOpenChange={setCreateDialogOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Create Role</DialogTitle>
            <DialogDescription>Create a new custom role with permissions</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="role-name">Role Name</Label>
              <Input id="role-name" value={newRoleName} onChange={(e) => setNewRoleName(e.target.value)} placeholder="e.g., Data Scientist" />
            </div>
            <div className="space-y-2">
              <Label htmlFor="role-desc">Description</Label>
              <Textarea id="role-desc" value={newRoleDesc} onChange={(e) => setNewRoleDesc(e.target.value)} placeholder="Role description" />
            </div>
            <div className="space-y-2">
              <Label>Permissions</Label>
              <div className="max-h-48 overflow-y-auto space-y-2 rounded-md border p-3">
                {permissions.map((perm) => (
                  <label key={perm.id} className="flex items-center gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={selectedPermissionIds.includes(perm.id)}
                      onChange={() => togglePermission(perm.id)}
                      className="h-4 w-4 rounded border-gray-300"
                    />
                    <div>
                      <p className="text-sm font-medium">{perm.name}</p>
                      <p className="text-xs text-muted-foreground">{perm.description}</p>
                    </div>
                  </label>
                ))}
                {permissions.length === 0 && (
                  <p className="text-sm text-muted-foreground">No permissions available</p>
                )}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateDialogOpen(false)}>Cancel</Button>
            <Button onClick={handleCreateRole} disabled={isSubmitting || !newRoleName.trim()}>
              {isSubmitting ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Creating...</> : "Create"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={editDialogOpen} onOpenChange={setEditDialogOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Edit Role</DialogTitle>
            <DialogDescription>
              {selectedRole?.name === "SuperAdmin"
                ? "Manage SuperAdmin role description and system permissions."
                : `Update role details and permissions for "${selectedRole?.name}".`}
            </DialogDescription>
          </DialogHeader>
          {selectedRole && (
            <div className="space-y-4">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label htmlFor="edit-role-name">Role Name</Label>
                  {selectedRole.name === "SuperAdmin" ? (
                    <Badge variant="outline" className="text-[10px] bg-purple-500/10 text-purple-700 border-purple-200">
                      System Owner
                    </Badge>
                  ) : selectedRole.is_system ? (
                    <Badge variant="secondary" className="text-[10px]">
                      System Role (Name locked)
                    </Badge>
                  ) : null}
                </div>
                <Input
                  id="edit-role-name"
                  value={editRoleName}
                  onChange={(e) => setEditRoleName(e.target.value)}
                  placeholder="Role name"
                  disabled={selectedRole.is_system}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="edit-role-desc">Description</Label>
                <Textarea
                  id="edit-role-desc"
                  value={editRoleDesc}
                  onChange={(e) => setEditRoleDesc(e.target.value)}
                  placeholder="Role description"
                />
              </div>
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label>Permissions</Label>
                  <span className="text-xs text-muted-foreground">
                    {selectedPermissionIds.length} selected
                  </span>
                </div>
                <div className="max-h-56 overflow-y-auto space-y-2 rounded-md border p-3">
                  {permissions.map((perm) => (
                    <label key={perm.id} className="flex items-center gap-3 cursor-pointer hover:bg-muted/50 p-1.5 rounded">
                      <input
                        type="checkbox"
                        checked={selectedPermissionIds.includes(perm.id)}
                        onChange={() => togglePermission(perm.id)}
                        className="h-4 w-4 rounded border-gray-300 text-primary"
                      />
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium leading-none">{perm.name}</p>
                        <p className="text-xs text-muted-foreground mt-0.5">{perm.description}</p>
                      </div>
                    </label>
                  ))}
                  {permissions.length === 0 && (
                    <p className="text-sm text-muted-foreground">No permissions available</p>
                  )}
                </div>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditDialogOpen(false)}>Cancel</Button>
            <Button onClick={handleUpdateRole} disabled={isSubmitting || !editRoleName.trim()}>
              {isSubmitting ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Saving...</> : "Save Changes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Role Confirmation Dialog */}
      <Dialog open={!!deleteRoleTarget} onOpenChange={(o) => { if (!o) setDeleteRoleTarget(null) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Role</DialogTitle>
            <DialogDescription>
              Are you sure you want to delete the role &quot;{deleteRoleTarget?.name}&quot;? Users assigned to this role will lose its permissions. This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setDeleteRoleTarget(null)} disabled={isDeletingRole}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleDeleteRole} disabled={isDeletingRole}>
              {isDeletingRole ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Trash2 className="mr-2 h-4 w-4" />}
              Delete Role
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
