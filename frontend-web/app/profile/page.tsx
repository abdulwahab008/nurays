'use client';

import { useEffect, useRef, useState } from 'react';
import { loginUrlHere } from '@/lib/auth-redirect';
import { apiClient, apiErrorMessage } from '@/lib/api-client';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { userProfileService, UserProfile, type Address } from '@/lib/services/user-profile.service';
import { Button } from '@/components/ui/button';
import { LoadError } from '@/components/ui/LoadError';
import { StatusPill } from '@/components/ui/StatusPill';
import { useToast } from '@/components/ui/toast';
import { useAuthStore, hasSession } from '@/lib/store/auth-store';
import { RiderVehicleCard } from '@/components/profile/RiderVehicleCard';
import { PersonalInfoSection } from '@/components/account/PersonalInfoSection';
import { LanguageSection } from '@/components/account/LanguageSection';
import { AppearanceSection } from '@/components/account/AppearanceSection';
import { AccountSecuritySection } from '@/components/account/AccountSecuritySection';
import { SignOutCard } from '@/components/account/SignOutCard';
import { DangerZoneSection } from '@/components/account/DangerZoneSection';
import { DashboardLayout, HUB_MANAGER_SIDEBAR_ITEMS, RIDER_SIDEBAR_ITEMS } from '@/components/layout/DashboardShell';
import { useT } from '@/lib/i18n';
import { accountMessages } from '@/lib/i18n/messages/account';
import {
  Store,
  Bike,
  Camera,
  MapPin,
  BarChart3,
  Heart,
  Wallet,
  Bell,
  LifeBuoy,
  ChevronRight,
  Settings,
  Snowflake,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';

export default function ProfilePage() {
  const router = useRouter();
  const { isAuthenticated, user, logout } = useAuthStore(useShallow((s) => ({ isAuthenticated: s.isAuthenticated, user: s.user, logout: s.logout })));
  // Set when this page signs the person out itself (the button, or closing the account): the page is then already on its way to the
  // home page, and the "sign in to see your profile" redirect below must not send it to the sign-in page instead.
  const leaving = useRef(false);
  const leaveSignedOut = () => {
    leaving.current = true;
    logout();
    router.push('/');
  };

  const { showToast } = useToast();
  const t = useT(accountMessages);
  const roleLabel = (type?: string) => {
    const key = `role.${type || 'customer'}` as keyof typeof accountMessages.en;
    return key in accountMessages.en ? t(key) : (type as string);
  };
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);
  // Why the profile could not be read; shown instead of a blank profile ("Not provided", "Not set"), which Edit would then save.
  const [loadError, setLoadError] = useState<unknown>(null);
  const [defaultAddress, setDefaultAddress] = useState<Address | null>(null);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);

  const isRider = (user?.userType ?? user?.user_type) === 'rider';
  // A hub manager has no customer things (addresses, wallet, saved kitchens): their own frame and links, as a rider has.
  const isHubManager = (user?.userType ?? user?.user_type) === 'hub_manager';
  const sidebarItems = isRider ? RIDER_SIDEBAR_ITEMS : isHubManager ? HUB_MANAGER_SIDEBAR_ITEMS : undefined;
  const layoutRole = isRider ? 'rider' : isHubManager ? 'hub_manager' : 'customer';
  // The settings sections are shared with the rider's and kitchen's settings, still boxed there. A customer's page
  // takes the boxes off from here; once those screens are flat too, move this into the sections themselves.
  const flat = layoutRole === 'customer';
  const flatSections =
    'space-y-0 [&>*]:rounded-none [&>*]:border-0 [&>*]:border-t [&>*]:border-line [&>*]:bg-transparent [&>*]:px-0 [&>*]:py-6 [&>*:first-child]:border-t-0 [&>*:first-child]:pt-0';

  // A new photo is uploaded (resized by the server), then set as the profile picture.
  const changePhoto = async (file: File) => {
    setUploadingPhoto(true);
    try {
      const body = new FormData();
      body.append('avatar', file);
      const uploaded = await apiClient.post<{ data: { url: string } }>('/upload/avatar', body, { headers: { 'Content-Type': 'multipart/form-data' } });
      await userProfileService.updateAvatar(uploaded.data.data.url);
      showToast(t('photoUpdated'), 'success');
      loadProfile();
    } catch (err) {
      showToast(apiErrorMessage(err, t('photoUpdateFailed')), 'error');
    } finally {
      setUploadingPhoto(false);
      if (photoInputRef.current) photoInputRef.current.value = '';
    }
  };

  const loadProfile = async () => {
    setLoading(true);
    setLoadError(null);
    // Where the person gets food delivered is their default address, not the city typed on the profile.
    userProfileService
      .getAddresses()
      .then((res) => setDefaultAddress(res.data.find((a) => a.isDefault) ?? res.data[0] ?? null))
      .catch(() => setDefaultAddress(null));
    try {
      const response = await userProfileService.getProfile();
      setProfile(response.data);
    } catch (error) {
      console.error('Failed to load profile:', error);
      setLoadError(error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (leaving.current) return;
    if (!hasSession()) {
      router.replace(loginUrlHere());
      return;
    }
    loadProfile();
  }, [isAuthenticated]);

  if (loading) {
    return (
      <DashboardLayout
        title={t('myProfile')}
        subtitle={t('manageAccount')}
        sidebarItems={sidebarItems}
        userType={layoutRole}
      >
        <div role="status" className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
          <span className="w-4 h-4 border-2 border-brand border-t-transparent rounded-full animate-spin" aria-hidden />
          {t('loadingProfile')}
        </div>
      </DashboardLayout>
    );
  }

  if (loadError && !profile) {
    return (
      <DashboardLayout title={t('myProfile')} subtitle={t('manageAccount')} sidebarItems={sidebarItems} userType={layoutRole}>
        <div className="max-w-xl mx-auto my-12">
          <LoadError error={loadError} onRetry={loadProfile} title={t('profileLoadFailed')} />
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout
      title={t('myProfile')}
      subtitle={t('manageAccountSettings')}
      sidebarItems={sidebarItems}
      userType={layoutRole}
    >
      <div className={`grid grid-cols-1 lg:grid-cols-3 gap-6 ${flat ? 'lg:gap-10' : ''}`}>
        <div className="lg:col-span-1">
          <div className={`rounded-[20px] border border-line bg-surface p-5 ${flat ? 'shadow-[var(--shadow-card)]' : ''}`}>
            <div className="flex items-center gap-4">
              {profile?.profile?.avatarUrl ? (
                <img src={profile.profile.avatarUrl} alt={profile.profile.fullName} className="size-16 shrink-0 rounded-full object-cover" />
              ) : (
                <div aria-hidden className="flex size-16 shrink-0 items-center justify-center rounded-full bg-brand text-2xl font-semibold text-on-brand">
                  {profile?.profile?.fullName?.charAt(0).toUpperCase() || 'U'}
                </div>
              )}
              <div className="min-w-0">
                <h2 className="text-xl font-semibold tracking-tight text-ink break-words">{profile?.profile?.fullName || t('user')}</h2>
                <p className="text-sm text-muted break-words">{profile?.email || profile?.phone || t('role.customer')}</p>
                <div className="mt-1.5 flex flex-wrap gap-1.5 empty:hidden">
                  {profile?.userType && profile.userType !== 'customer' && (
                    <StatusPill>{roleLabel(profile.userType)}</StatusPill>
                  )}
                  {profile?.emailVerified && <StatusPill tone="good">{t('verified')}</StatusPill>}
                </div>
              </div>
            </div>
            <div className="mt-4">
              <input
                ref={photoInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void changePhoto(file);
                }}
              />
              <Button
                variant="outline"
                className="w-full"
                disabled={uploadingPhoto}
                onClick={() => photoInputRef.current?.click()}
              >
                <Camera className="w-4 h-4" /> {uploadingPhoto ? t('uploadingPhoto') : t('changePhoto')}
              </Button>
            </div>
          </div>

          {/* Everything else a customer keeps here: on a phone the tab bar has only Home, Orders, Tray and Profile. */}
          <nav aria-labelledby="quick-links" className={`mt-6 ${flat ? 'border-y border-line' : 'rounded-[20px] border border-line bg-surface p-2'}`}>
            <h2 id="quick-links" className="sr-only">{t('quickLinks')}</h2>
            <ul className="divide-y divide-line">
              {(isRider ? [
                { href: '/riders/settings', icon: Settings, label: t('riderSettings') },
                { href: '/riders/dashboard', icon: Bike, label: t('riderDeliveries') },
                { href: '/notifications/settings', icon: Bell, label: t('notifications') },
                { href: '/support', icon: LifeBuoy, label: t('helpSupport') },
              ] : isHubManager ? [
                { href: '/hub', icon: Snowflake, label: t('hubConsole') },
                { href: '/notifications/settings', icon: Bell, label: t('notifications') },
                { href: '/support', icon: LifeBuoy, label: t('helpSupport') },
              ] : [
                { href: '/profile/addresses', icon: MapPin, label: t('addresses') },
                { href: '/favorites', icon: Heart, label: t('savedKitchens') },
                { href: '/wallet', icon: Wallet, label: t('walletLink') },
                { href: '/notifications', icon: Bell, label: t('notifications') },
                { href: '/support', icon: LifeBuoy, label: t('helpSupport') },
                profile?.userType === 'seller'
                  ? { href: '/sellers/dashboard', icon: BarChart3, label: t('sellerDashboard') }
                  : { href: '/sellers/register', icon: Store, label: t('becomeSeller') },
              ]).map(({ href, icon: Icon, label }) => (
                <li key={href}>
                  <Link href={href} className={`flex items-center gap-3 min-h-12 transition-colors ${flat ? 'hover:text-brand-ink' : 'px-3 rounded-xl hover:bg-raised'}`}>
                    <Icon className="w-5 h-5 text-muted shrink-0" aria-hidden />
                    <span className="flex-1 font-medium">{label}</span>
                    <ChevronRight className="rtl:-scale-x-100 w-4 h-4 text-muted" aria-hidden />
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        </div>

        <div className={`lg:col-span-2 ${flat ? flatSections : 'space-y-6'}`}>
          {profile && <PersonalInfoSection profile={profile} defaultAddress={defaultAddress} onReload={loadProfile} onSaved={setProfile} />}

          {isRider && <RiderVehicleCard />}

          <LanguageSection />

          <AppearanceSection />

          {profile && <AccountSecuritySection profile={profile} />}

          <SignOutCard onSignOut={leaveSignedOut} />

          <DangerZoneSection onClosed={leaveSignedOut} />
        </div>
      </div>
    </DashboardLayout>
  );
}
