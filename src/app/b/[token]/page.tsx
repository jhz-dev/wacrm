import { PortalBooking } from "@/components/scheduling/portal-booking";

type Props = { params: Promise<{ token: string }> };

export default async function SchedulingPortalPage({ params }: Props) {
  const { token } = await params;
  return <PortalBooking token={token} />;
}
