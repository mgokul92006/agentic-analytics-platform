import { Navigate, Route, Routes } from "react-router-dom"
import { DashboardLayout } from "@/components/layout/dashboard-layout"
import LoginPage from "@/pages/login"
import RegisterPage from "@/pages/register"
import ForgotPasswordPage from "@/pages/forgot-password"
import ResetPasswordPage from "@/pages/reset-password"
import DashboardPage from "@/pages/dashboard"
import ActivityPage from "@/pages/dashboard/activity"
import AnalyticsPage from "@/pages/dashboard/analytics"
import ConversationsPageWrapper from "@/pages/dashboard/conversations"
import ConversationDetailPageWrapper from "@/pages/dashboard/conversations/detail"
import DashboardsPage from "@/pages/dashboard/dashboards"
import DashboardDetailPage from "@/pages/dashboard/dashboards/detail"
import DatabasesPage from "@/pages/dashboard/databases"
import DatabaseDetailPage from "@/pages/dashboard/databases/detail"
import ProfilePage from "@/pages/dashboard/profile"
import ReportsPage from "@/pages/dashboard/reports"
import DashboardSettingsPage from "@/pages/dashboard/settings"
import AdminAuditPage from "@/pages/admin/audit"
import AdminRolesPage from "@/pages/admin/roles"
import SettingsPage from "@/pages/admin/settings"
import AdminUsersPage from "@/pages/admin/users"

export function App() {
  return (
    <Routes>
      <Route path="/" element={<Navigate to="/login" replace />} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />

      <Route element={<DashboardLayout />}>
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/dashboard/activity" element={<ActivityPage />} />
        <Route path="/dashboard/analytics" element={<AnalyticsPage />} />
        <Route path="/dashboard/conversations" element={<ConversationsPageWrapper />} />
        <Route path="/dashboard/conversations/:id" element={<ConversationDetailPageWrapper />} />
        <Route path="/dashboard/dashboards" element={<DashboardsPage />} />
        <Route path="/dashboard/dashboards/:id" element={<DashboardDetailPage />} />
        <Route path="/dashboard/databases" element={<DatabasesPage />} />
        <Route path="/dashboard/databases/:id" element={<DatabaseDetailPage />} />
        <Route path="/dashboard/profile" element={<ProfilePage />} />
        <Route path="/dashboard/reports" element={<ReportsPage />} />
        <Route path="/dashboard/settings" element={<DashboardSettingsPage />} />
        <Route path="/dashboard/settings/audit-logs" element={<Navigate to="/admin/audit" replace />} />

        <Route path="/admin/audit" element={<AdminAuditPage />} />
        <Route path="/admin/roles" element={<AdminRolesPage />} />
        <Route path="/admin/settings" element={<SettingsPage />} />
        <Route path="/admin/users" element={<AdminUsersPage />} />
      </Route>

      <Route path="*" element={<Navigate to="/login" replace />} />
    </Routes>
  )
}
